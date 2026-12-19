# app/rt_chat_ws.py
"""
WebSocket handler for realtime user-to-user chat.
Endpoint: /ws/rt?token=<JWT>
"""

from fastapi import WebSocket, WebSocketDisconnect, Query, HTTPException
from sqlalchemy.orm import Session, joinedload
from typing import Dict, Set, Optional
from datetime import datetime, timezone
from collections import defaultdict
from time import time
import json
import os
import re
import uuid
import asyncio

from pathlib import Path
from sqlalchemy import text
from .database import (
    SessionLocal,
    UserModel,
    RTConversationModel,
    RTConversationMemberModel,
    RTMessageModel,
    RTMessageReceiptModel,
    RTMessageReactionModel,
    RTPinnedMessageModel,
    UploadedFileModel,
    DATA_DIR,
    to_utc_iso,
    immediate_transaction,
)
from .security import verify_token

WS_CLOSE_AUTH_EVICT = 4401
MAX_WS_FRAME_BYTES = 256 * 1024
RT_ATTACHMENT_URL_RE = re.compile(r"^/uploads/rt_files/([0-9a-f-]{36}\.[A-Za-z0-9]+)$", re.IGNORECASE)


def _escape_like(term: str) -> str:
    escaped = term.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
    return f"%{escaped}%"


def _is_conversation_member(db: Session, conversation_id: str, user_id: str) -> bool:
    return (
        db.query(RTConversationMemberModel)
        .filter(
            RTConversationMemberModel.conversation_id == conversation_id,
            RTConversationMemberModel.user_id == user_id,
        )
        .first()
        is not None
    )


def _validate_ws_session(db: Session, user_id: str, token_tv: object, token_exp: float) -> bool:
    """Verify JWT expiry, DB user existence, verification flag, and strict integer token_version."""
    if time() >= token_exp or type(token_tv) is not int:
        return False
    user = db.query(UserModel).filter(UserModel.id == user_id).first()
    if not user or not user.is_verified:
        return False
    db_tv = int(user.token_version) if user.token_version is not None else 1
    return token_tv == db_tv


def _user_can_use_rt_attachment(db: Session, user_id: str, url: str) -> bool:
    """Ensure attachment URL is a valid rt_files path owned by user or already shared in a room they belong to."""
    match = RT_ATTACHMENT_URL_RE.match(url)
    if not match:
        return False
    filename = match.group(1)

    owned = (
        db.query(UploadedFileModel)
        .filter(
            UploadedFileModel.folder == "rt_files",
            UploadedFileModel.filename == filename,
            UploadedFileModel.owner_user_id == str(user_id),
        )
        .first()
    )
    if owned:
        return True

    # Pre-filter with slash-free filename so JSON-escaped slashes (\/) still match
    rows = db.execute(
        text(
            "SELECT m.attachments_json "
            "FROM rt_messages m "
            "JOIN rt_conversation_members cm ON cm.conversation_id = m.conversation_id "
            "WHERE cm.user_id = :uid AND m.deleted_at IS NULL "
            "AND m.attachments_json LIKE :pat ESCAPE '\\'"
        ),
        {"uid": str(user_id), "pat": _escape_like(filename)},
    ).fetchall()
    for (raw_att,) in rows:
        try:
            att_list = json.loads(raw_att) if isinstance(raw_att, str) else raw_att
        except Exception:
            continue
        if isinstance(att_list, list):
            for att in att_list:
                if isinstance(att, dict) and att.get("url") == url:
                    return True
    return False


class ConnectionManager:
    def __init__(self):
        # user_id -> set of WebSocket connections
        self.user_connections: Dict[str, Set[WebSocket]] = defaultdict(set)
        
        # conversation_id -> set of WebSocket connections (joined rooms)
        self.room_connections: Dict[str, Set[WebSocket]] = defaultdict(set)
        
        # WebSocket -> user_id mapping
        self.ws_to_user: Dict[WebSocket, str] = {}
        
        # WebSocket -> set of conversation_ids (rooms this socket joined)
        self.ws_to_rooms: Dict[WebSocket, Set[str]] = defaultdict(set)
        
        # Presence: user_id -> { is_online, last_seen_at }
        self.presence: Dict[str, dict] = {}
        
        # Rate limiting for msg:send (user_id -> list of timestamps)
        self.rate_limit_send: Dict[str, list] = defaultdict(list)

    async def kick_user(self, user_id: str, reason: str = "Session revoked"):
        """Close all active sockets for user_id with RFC 6455 close code 4401."""
        sockets = list(self.user_connections.get(user_id, set()))
        for ws in sockets:
            try:
                await ws.close(code=WS_CLOSE_AUTH_EVICT, reason=reason)
            except Exception:
                pass
            self.disconnect(ws)
    
    async def connect(self, websocket: WebSocket, user_id: str):
        await websocket.accept()
        self.user_connections[user_id].add(websocket)
        self.ws_to_user[websocket] = user_id
        self.presence[user_id] = {
            "is_online": True,
            "last_seen_at": datetime.now(timezone.utc).isoformat()
        }
        print(f"[WS] User {user_id} connected")
    
    def disconnect(self, websocket: WebSocket):
        user_id = self.ws_to_user.get(websocket)
        if not user_id:
            return
        
        self.user_connections[user_id].discard(websocket)
        if not self.user_connections[user_id]:
            del self.user_connections[user_id]
            self.presence[user_id] = {
                "is_online": False,
                "last_seen_at": datetime.now(timezone.utc).isoformat()
            }
        
        for room_id in self.ws_to_rooms[websocket]:
            self.room_connections[room_id].discard(websocket)
            if not self.room_connections[room_id]:
                del self.room_connections[room_id]
        
        del self.ws_to_user[websocket]
        del self.ws_to_rooms[websocket]
        print(f"[WS] User {user_id} disconnected")
    
    def join_room(self, websocket: WebSocket, conversation_id: str):
        self.room_connections[conversation_id].add(websocket)
        self.ws_to_rooms[websocket].add(conversation_id)
    
    async def send_to_user(self, user_id: str, message: dict):
        """Send message to all connections of a user."""
        if user_id not in self.user_connections:
            return
        
        data = json.dumps(message)
        dead_sockets = []
        for ws in self.user_connections[user_id]:
            try:
                await ws.send_text(data)
            except Exception as e:
                print(f"[WS] Error sending to user {user_id}: {e}")
                dead_sockets.append(ws)
        
        for ws in dead_sockets:
            self.disconnect(ws)
    
    async def send_to_room(self, conversation_id: str, message: dict, exclude_ws: Optional[WebSocket] = None):
        """Broadcast message to all connections in a room."""
        if conversation_id not in self.room_connections:
            return
        
        data = json.dumps(message)
        dead_sockets = []
        for ws in self.room_connections[conversation_id]:
            if ws == exclude_ws:
                continue
            try:
                await ws.send_text(data)
            except Exception as e:
                print(f"[WS] Error sending to room {conversation_id}: {e}")
                dead_sockets.append(ws)
        
        for ws in dead_sockets:
            self.disconnect(ws)
    
    async def send_to_socket(self, websocket: WebSocket, message: dict):
        """Send message to a specific socket."""
        try:
            await websocket.send_text(json.dumps(message))
        except Exception as e:
            print(f"[WS] Error sending to socket: {e}")
            self.disconnect(websocket)
    
    async def broadcast_system_event(self, event_type: str, data: dict):
        """Broadcast system event to all connected WebSocket clients."""
        message = {
            "type": event_type,
            "data": data
        }
        data_json = json.dumps(message)
        dead_sockets = []
        
        # Iterate through all user connections
        for user_id, connections in self.user_connections.items():
            for ws in connections:
                try:
                    await ws.send_text(data_json)
                except Exception as e:
                    print(f"[WS] Error broadcasting to user {user_id}: {e}")
                    dead_sockets.append(ws)
        
        # Clean up dead sockets
        for ws in dead_sockets:
            self.disconnect(ws)
    
    def check_rate_limit_send(self, user_id: str, limit: int = 5, window: int = 1) -> bool:
        """Check if user exceeded send rate limit (5 msg/s)."""
        now = time()
        timestamps = self.rate_limit_send[user_id]
        timestamps[:] = [ts for ts in timestamps if now - ts < window]
        if len(timestamps) >= limit:
            return False
        timestamps.append(now)
        return True


manager = ConnectionManager()


async def handle_client_hello(websocket: WebSocket, user_id: str, data: dict, db: Session):
    """
    Handle client:hello event.
    Expected data: { deviceId, appVersion, lastSync: { conversationId: lastServerMessageId } }
    """
    device_id = data.get("deviceId")
    app_version = data.get("appVersion")
    last_sync = data.get("lastSync", {})
    
    response = {
        "type": "server:hello",
        "reqId": data.get("reqId"),
        "data": {
            "userId": user_id,
            "serverTime": datetime.now(timezone.utc).isoformat(),
            "heartbeatIntervalMs": 30000
        }
    }
    await manager.send_to_socket(websocket, response)


async def handle_conv_join(websocket: WebSocket, user_id: str, data: dict, db: Session):
    """
    Handle conv:join event.
    Expected data: { conversationId }
    """
    conversation_id = data.get("conversationId")
    if not conversation_id:
        await manager.send_to_socket(websocket, {
            "type": "error",
            "reqId": data.get("_reqId"),
            "data": {"code": "INVALID_REQUEST", "message": "conversationId required"}
        })
        return
    
    # Check membership
    is_member = db.query(RTConversationMemberModel).filter(
        RTConversationMemberModel.conversation_id == conversation_id,
        RTConversationMemberModel.user_id == user_id
    ).first()
    
    if not is_member:
        await manager.send_to_socket(websocket, {
            "type": "error",
            "reqId": data.get("_reqId"),
            "data": {"code": "FORBIDDEN", "message": "Not a member"}
        })
        return
    
    manager.join_room(websocket, conversation_id)
    print(f"[WS] User {user_id} joined room {conversation_id}")


async def handle_msg_send(websocket: WebSocket, user_id: str, data: dict, db: Session):
    """
    Handle msg:send event.
    Expected data: { conversationId, clientMessageId, content, contentType, attachments?, replyToId?, createdAtClient }
    """
    conversation_id = data.get("conversationId")
    client_message_id = data.get("clientMessageId")
    content = data.get("content", "")
    content_type = data.get("contentType", "text")
    attachments = data.get("attachments")
    reply_to_id = data.get("replyToId")  # NEW: Accept reply reference
    created_at_client = data.get("createdAtClient")
    req_id = data.get("_reqId")
    
    if not all([conversation_id, client_message_id]):
        await manager.send_to_socket(websocket, {
            "type": "error",
            "reqId": req_id,
            "data": {"code": "INVALID_REQUEST", "message": "conversationId and clientMessageId required"}
        })
        return
    
    # Rate limit
    if not manager.check_rate_limit_send(user_id):
        await manager.send_to_socket(websocket, {
            "type": "error",
            "reqId": req_id,
            "data": {"code": "RATE_LIMIT", "message": "Too many messages"}
        })
        return
    
    # Check membership
    is_member = db.query(RTConversationMemberModel).filter(
        RTConversationMemberModel.conversation_id == conversation_id,
        RTConversationMemberModel.user_id == user_id
    ).first()
    
    if not is_member:
        await manager.send_to_socket(websocket, {
            "type": "error",
            "reqId": req_id,
            "data": {"code": "FORBIDDEN", "message": "Not a member"}
        })
        return
    
    # Validate content type & length
    if not isinstance(content, str) or len(content) > 4000:
        await manager.send_to_socket(websocket, {
            "type": "error",
            "reqId": req_id,
            "data": {"code": "INVALID_REQUEST", "message": "Content must be a string up to 4000 chars"}
        })
        return

    # Validate replyToId belongs to the same conversation
    if reply_to_id is not None:
        if not isinstance(reply_to_id, str) or not reply_to_id:
            await manager.send_to_socket(websocket, {
                "type": "error",
                "reqId": req_id,
                "data": {"code": "INVALID_REQUEST", "message": "Invalid replyToId"}
            })
            return
        reply_msg = db.query(RTMessageModel).filter(
            RTMessageModel.id == reply_to_id,
            RTMessageModel.conversation_id == conversation_id,
        ).first()
        if not reply_msg:
            await manager.send_to_socket(websocket, {
                "type": "error",
                "reqId": req_id,
                "data": {"code": "INVALID_REQUEST", "message": "Reply target not found in this conversation"}
            })
            return

    # Validate attachments format and ownership/membership
    if attachments is not None:
        if not isinstance(attachments, list) or len(attachments) > 10:
            await manager.send_to_socket(websocket, {
                "type": "error",
                "reqId": req_id,
                "data": {"code": "INVALID_REQUEST", "message": "Invalid attachments list"}
            })
            return
        for att in attachments:
            if not isinstance(att, dict) or not isinstance(att.get("url"), str):
                await manager.send_to_socket(websocket, {
                    "type": "error",
                    "reqId": req_id,
                    "data": {"code": "INVALID_REQUEST", "message": "Each attachment must include a valid url"}
                })
                return
            att_url = att["url"]
            if not RT_ATTACHMENT_URL_RE.match(att_url):
                await manager.send_to_socket(websocket, {
                    "type": "error",
                    "reqId": req_id,
                    "data": {"code": "INVALID_REQUEST", "message": "Invalid attachment URL"}
                })
                return
            if not _user_can_use_rt_attachment(db, user_id, att_url):
                await manager.send_to_socket(websocket, {
                    "type": "error",
                    "reqId": req_id,
                    "data": {"code": "FORBIDDEN", "message": "Access denied to attachment"}
                })
                return
    
    # Check idempotency
    created_at_server = datetime.now(timezone.utc)
    server_message_id = str(uuid.uuid4())
    existing_ack = None
    with immediate_transaction(db):
        existing_msg = db.query(RTMessageModel).filter(
            RTMessageModel.sender_id == user_id,
            RTMessageModel.client_message_id == client_message_id
        ).first()
        if existing_msg:
            existing_ack = {
                "conversationId": conversation_id,
                "clientMessageId": client_message_id,
                "serverMessageId": existing_msg.id,
                "createdAtServer": to_utc_iso(existing_msg.created_at),
            }
        else:
            new_msg = RTMessageModel(
                id=server_message_id,
                conversation_id=conversation_id,
                sender_id=user_id,
                client_message_id=client_message_id,
                content=content,
                content_type=content_type,
                attachments_json=attachments,
                reply_to_id=reply_to_id,
                created_at=created_at_server
            )
            db.add(new_msg)

            members = db.query(RTConversationMemberModel).filter(
                RTConversationMemberModel.conversation_id == conversation_id
            ).all()
            for member in members:
                db.add(RTMessageReceiptModel(
                    message_id=server_message_id,
                    user_id=member.user_id,
                    delivered_at=None if member.user_id != user_id else created_at_server,
                    read_at=None
                ))

            conv = db.query(RTConversationModel).filter(RTConversationModel.id == conversation_id).first()
            if conv:
                conv.updated_at = created_at_server
            db.flush()

    if existing_ack is not None:
        await manager.send_to_socket(websocket, {
            "type": "msg:ack",
            "reqId": req_id,
            "data": existing_ack,
        })
        return

    conv = db.query(RTConversationModel).filter(RTConversationModel.id == conversation_id).first()
    sender = db.query(UserModel).filter(UserModel.id == user_id).first()
    members_with_users = db.query(RTConversationMemberModel).filter(
        RTConversationMemberModel.conversation_id == conversation_id
    ).options(joinedload(RTConversationMemberModel.user)).all()
    
    # Send ACK to sender
    await manager.send_to_socket(websocket, {
        "type": "msg:ack",
        "reqId": req_id,
        "data": {
            "conversationId": conversation_id,
            "clientMessageId": client_message_id,
            "serverMessageId": server_message_id,
            "createdAtServer": to_utc_iso(created_at_server)
        }
    })
    
    # Build message DTO
    message_dto = {
        "id": server_message_id,
        "conversationId": conversation_id,
        "senderId": user_id,
        "clientMessageId": client_message_id,
        "content": content,
        "contentType": content_type,
        "attachments": attachments,
        "replyToId": reply_to_id,  # NEW: Include reply reference
        "createdAt": to_utc_iso(created_at_server),
        "editedAt": None,
        "deletedAt": None,
        "senderEmail": sender.email if sender else None,
        "senderDisplayName": sender.display_name if sender else None,
        "senderAvatarUrl": sender.avatar_url if sender else None
    }
    
    # Broadcast msg:new to ALL members (including sender for multi-device support)
    for member in members_with_users:
        await manager.send_to_user(member.user_id, {
            "type": "msg:new",
            "data": {"message": message_dto}
        })
    
    # Build conversation DTO and broadcast conv:upsert to all members
    members_dto = []
    for m in members_with_users:
        members_dto.append({
            "userId": m.user_id,
            "role": m.role,
            "joinedAt": to_utc_iso(m.joined_at),
            "isAccepted": m.is_accepted,
            "userEmail": m.user.email if m.user else None,
            "userDisplayName": m.user.display_name if m.user else None,
            "userAvatarUrl": m.user.avatar_url if m.user else None
        })
    
    last_message_dto = {
        "id": server_message_id,
        "content": content,
        "senderId": user_id,
        "createdAt": to_utc_iso(created_at_server)
    }
    
    # Calculate unreadCount for each member
    for member in members_with_users:
        unread = 0
        if member.user_id != user_id:
            # Count unread messages for this member
            unread = db.query(RTMessageModel).filter(
                RTMessageModel.conversation_id == conversation_id,
                RTMessageModel.sender_id != member.user_id,
                RTMessageModel.deleted_at.is_(None)
            ).join(
                RTMessageReceiptModel,
                (RTMessageReceiptModel.message_id == RTMessageModel.id) &
                (RTMessageReceiptModel.user_id == member.user_id)
            ).filter(
                RTMessageReceiptModel.read_at.is_(None)
            ).count()
        
        conv_dto = {
            "id": conv.id,
            "type": conv.type,
            "title": conv.title,
            "relatedEntityType": conv.related_entity_type,
            "relatedEntityId": conv.related_entity_id,
            "createdAt": to_utc_iso(conv.created_at),
            "updatedAt": to_utc_iso(conv.updated_at),
            "members": members_dto,
            "lastMessage": last_message_dto,
            "unreadCount": unread
        }
        
        await manager.send_to_user(member.user_id, {
            "type": "conv:upsert",
            "data": {"conversation": conv_dto}
        })
    
    # Mark delivered for online members atomically, then broadcast after commit
    online_recipient_ids = [
        member.user_id
        for member in members_with_users
        if member.user_id != user_id and member.user_id in manager.user_connections
    ]
    delivered_events: list[tuple[str, str]] = []
    if online_recipient_ids:
        delivered_at = datetime.now(timezone.utc)
        delivered_at_iso = to_utc_iso(delivered_at)
        with immediate_transaction(db):
            for recipient_uid in online_recipient_ids:
                receipt = db.query(RTMessageReceiptModel).filter(
                    RTMessageReceiptModel.message_id == server_message_id,
                    RTMessageReceiptModel.user_id == recipient_uid
                ).first()
                if receipt:
                    receipt.delivered_at = delivered_at
                    delivered_events.append((recipient_uid, delivered_at_iso))
            db.flush()

        for recipient_uid, delivered_iso in delivered_events:
            await manager.send_to_user(user_id, {
                "type": "msg:delivered",
                "data": {
                    "conversationId": conversation_id,
                    "messageId": server_message_id,
                    "userId": recipient_uid,
                    "deliveredAt": delivered_iso
                }
            })


async def handle_msg_read(websocket: WebSocket, user_id: str, data: dict, db: Session):
    """
    Handle msg:read event.
    Expected data: { conversationId, lastReadMessageId }
    """
    conversation_id = data.get("conversationId")
    last_read_message_id = data.get("lastReadMessageId")
    req_id = data.get("_reqId") or data.get("reqId")

    if not all([conversation_id, last_read_message_id]):
        await manager.send_to_socket(websocket, {
            "type": "error",
            "reqId": req_id,
            "data": {"code": "INVALID_REQUEST", "message": "conversationId and lastReadMessageId required"}
        })
        return

    if not _is_conversation_member(db, conversation_id, user_id):
        await manager.send_to_socket(websocket, {
            "type": "error",
            "reqId": req_id,
            "data": {"code": "FORBIDDEN", "message": "Not a member"}
        })
        return

    read_at = datetime.now(timezone.utc)
    read_at_iso = to_utc_iso(read_at)
    read_events: list[tuple[str, str]] = []
    with immediate_transaction(db):
        last_read_msg = db.query(RTMessageModel).filter(
            RTMessageModel.id == last_read_message_id,
            RTMessageModel.conversation_id == conversation_id,
        ).first()
        if last_read_msg:
            messages_to_mark = db.query(RTMessageModel).filter(
                RTMessageModel.conversation_id == conversation_id,
                RTMessageModel.created_at <= last_read_msg.created_at,
                RTMessageModel.sender_id != user_id,
                RTMessageModel.deleted_at.is_(None)
            ).all()
            for msg in messages_to_mark:
                receipt = db.query(RTMessageReceiptModel).filter(
                    RTMessageReceiptModel.message_id == msg.id,
                    RTMessageReceiptModel.user_id == user_id
                ).first()
                if receipt and not receipt.read_at:
                    receipt.read_at = read_at
                    read_events.append((msg.sender_id, msg.id))
            db.flush()

    for sender_uid, msg_id in read_events:
        await manager.send_to_user(sender_uid, {
            "type": "msg:read",
            "data": {
                "conversationId": conversation_id,
                "messageId": msg_id,
                "userId": user_id,
                "readAt": read_at_iso
            }
        })


async def handle_typing(websocket: WebSocket, user_id: str, data: dict, db: Session):
    """
    Handle typing event.
    Expected data: { conversationId, isTyping }
    """
    conversation_id = data.get("conversationId")
    is_typing = bool(data.get("isTyping", False))

    if not conversation_id:
        return

    if not _is_conversation_member(db, conversation_id, user_id):
        return

    # Broadcast to room (exclude sender)
    await manager.send_to_room(conversation_id, {
        "type": "typing",
        "data": {
            "conversationId": conversation_id,
            "userId": user_id,
            "isTyping": is_typing
        }
    }, exclude_ws=websocket)


async def handle_msg_pin(websocket: WebSocket, user_id: str, data: dict, db: Session):
    """
    Handle msg:pin event - Pin a message in a conversation.
    Expected data: { conversationId, messageId }
    Broadcasts msg:pinned to all conversation members.
    """
    conversation_id = data.get("conversationId")
    message_id = data.get("messageId")
    req_id = data.get("_reqId")
    
    if not all([conversation_id, message_id]):
        await manager.send_to_socket(websocket, {
            "type": "error",
            "reqId": req_id,
            "data": {"code": "INVALID_REQUEST", "message": "conversationId and messageId required"}
        })
        return
    
    membership = db.query(RTConversationMemberModel).filter(
        RTConversationMemberModel.conversation_id == conversation_id,
        RTConversationMemberModel.user_id == user_id
    ).first()
    if not membership:
        await manager.send_to_socket(websocket, {
            "type": "error",
            "reqId": req_id,
            "data": {"code": "FORBIDDEN", "message": "Not a conversation member"}
        })
        return
    
    message = db.query(RTMessageModel).filter(
        RTMessageModel.id == message_id,
        RTMessageModel.conversation_id == conversation_id,
        RTMessageModel.deleted_at.is_(None),
    ).first()
    if not message:
        await manager.send_to_socket(websocket, {
            "type": "error",
            "reqId": req_id,
            "data": {"code": "NOT_FOUND", "message": "Message not found"}
        })
        return
    
    existing = db.query(RTPinnedMessageModel).filter(
        RTPinnedMessageModel.conversation_id == conversation_id,
        RTPinnedMessageModel.message_id == message_id
    ).first()
    if existing:
        await manager.send_to_socket(websocket, {
            "type": "msg:pin:ack",
            "reqId": req_id,
            "data": {"success": True, "alreadyPinned": True}
        })
        return
    
    pinned_at = datetime.now(timezone.utc)
    with immediate_transaction(db):
        pinned = RTPinnedMessageModel(
            conversation_id=conversation_id,
            message_id=message_id,
            pinned_by=user_id,
            pinned_at=pinned_at
        )
        db.add(pinned)
        db.flush()
        pinned_at_iso = to_utc_iso(pinned_at)
        member_ids = [
            m.user_id
            for m in db.query(RTConversationMemberModel).filter(
                RTConversationMemberModel.conversation_id == conversation_id
            ).all()
        ]
    
    await manager.send_to_socket(websocket, {
        "type": "msg:pin:ack",
        "reqId": req_id,
        "data": {"success": True, "pinnedAt": pinned_at_iso}
    })
    
    for member_uid in member_ids:
        await manager.send_to_user(member_uid, {
            "type": "msg:pinned",
            "data": {
                "conversationId": conversation_id,
                "messageId": message_id,
                "pinnedBy": user_id,
                "pinnedAt": pinned_at_iso
            }
        })


async def handle_msg_unpin(websocket: WebSocket, user_id: str, data: dict, db: Session):
    """
    Handle msg:unpin event - Unpin a message from a conversation.
    Expected data: { conversationId, messageId }
    Broadcasts msg:unpinned to all conversation members.
    """
    conversation_id = data.get("conversationId")
    message_id = data.get("messageId")
    req_id = data.get("_reqId")
    
    if not all([conversation_id, message_id]):
        await manager.send_to_socket(websocket, {
            "type": "error",
            "reqId": req_id,
            "data": {"code": "INVALID_REQUEST", "message": "conversationId and messageId required"}
        })
        return
    
    membership = db.query(RTConversationMemberModel).filter(
        RTConversationMemberModel.conversation_id == conversation_id,
        RTConversationMemberModel.user_id == user_id
    ).first()
    if not membership:
        await manager.send_to_socket(websocket, {
            "type": "error",
            "reqId": req_id,
            "data": {"code": "FORBIDDEN", "message": "Not a conversation member"}
        })
        return
    
    with immediate_transaction(db):
        pinned = db.query(RTPinnedMessageModel).filter(
            RTPinnedMessageModel.conversation_id == conversation_id,
            RTPinnedMessageModel.message_id == message_id
        ).first()
        if not pinned:
            was_not_pinned = True
            member_ids = []
        else:
            was_not_pinned = False
            db.delete(pinned)
            db.flush()
            member_ids = [
                m.user_id
                for m in db.query(RTConversationMemberModel).filter(
                    RTConversationMemberModel.conversation_id == conversation_id
                ).all()
            ]
    if was_not_pinned:
        await manager.send_to_socket(websocket, {
            "type": "msg:unpin:ack",
            "reqId": req_id,
            "data": {"success": True, "wasNotPinned": True}
        })
        return

    await manager.send_to_socket(websocket, {
        "type": "msg:unpin:ack",
        "reqId": req_id,
        "data": {"success": True}
    })

    for member_uid in member_ids:
        await manager.send_to_user(member_uid, {
            "type": "msg:unpinned",
            "data": {
                "conversationId": conversation_id,
                "messageId": message_id,
                "unpinnedBy": user_id
            }
        })


async def handle_msg_edit(websocket: WebSocket, user_id: str, data: dict, db: Session):
    """
    Handle msg:edit event.
    Expected data: { conversationId, messageId, content }
    """
    conversation_id = data.get("conversationId")
    message_id = data.get("messageId")
    new_content = data.get("content", "")
    req_id = data.get("_reqId")
    
    if not all([conversation_id, message_id, new_content]):
        await manager.send_to_socket(websocket, {
            "type": "error",
            "reqId": req_id,
            "data": {"code": "INVALID_REQUEST", "message": "conversationId, messageId, and content required"}
        })
        return
    
    # Validate content type and length
    if not isinstance(new_content, str) or len(new_content) > 4000:
        await manager.send_to_socket(websocket, {
            "type": "error",
            "reqId": req_id,
            "data": {"code": "INVALID_REQUEST", "message": "Content must be a string up to 4000 chars"}
        })
        return
    
    # Verify membership before checking message existence
    if not _is_conversation_member(db, conversation_id, user_id):
        await manager.send_to_socket(websocket, {
            "type": "error",
            "reqId": req_id,
            "data": {"code": "FORBIDDEN", "message": "Not a member"}
        })
        return

    err_code: Optional[str] = None
    err_msg: Optional[str] = None
    edited_at_iso = ""
    message_dto: dict = {}
    member_ids: list[str] = []
    with immediate_transaction(db):
        msg = db.query(RTMessageModel).filter(
            RTMessageModel.id == message_id,
            RTMessageModel.conversation_id == conversation_id
        ).first()
        if not msg:
            err_code, err_msg = "NOT_FOUND", "Message not found"
        elif msg.sender_id != user_id:
            err_code, err_msg = "FORBIDDEN", "Can only edit your own messages"
        elif msg.deleted_at:
            err_code, err_msg = "FORBIDDEN", "Cannot edit deleted message"
        else:
            msg.content = new_content
            msg.edited_at = datetime.now(timezone.utc)
            db.flush()
            sender = db.query(UserModel).filter(UserModel.id == user_id).first()
            edited_at_iso = to_utc_iso(msg.edited_at)
            message_dto = {
                "id": msg.id,
                "conversationId": msg.conversation_id,
                "senderId": msg.sender_id,
                "clientMessageId": msg.client_message_id,
                "content": msg.content,
                "contentType": msg.content_type,
                "attachments": msg.attachments_json,
                "createdAt": to_utc_iso(msg.created_at),
                "editedAt": edited_at_iso,
                "deletedAt": None,
                "senderEmail": sender.email if sender else None,
                "senderDisplayName": sender.display_name if sender else None,
                "senderAvatarUrl": sender.avatar_url if sender else None
            }
            member_ids = [
                m.user_id
                for m in db.query(RTConversationMemberModel).filter(
                    RTConversationMemberModel.conversation_id == conversation_id
                ).all()
            ]
    if err_code:
        await manager.send_to_socket(websocket, {
            "type": "error",
            "reqId": req_id,
            "data": {"code": err_code, "message": err_msg}
        })
        return
    
    # Send ACK to sender
    await manager.send_to_socket(websocket, {
        "type": "msg:edit:ack",
        "reqId": req_id,
        "data": {
            "conversationId": conversation_id,
            "messageId": message_id,
            "editedAt": edited_at_iso
        }
    })
    
    # Broadcast msg:edit to all members
    for member_uid in member_ids:
        await manager.send_to_user(member_uid, {
            "type": "msg:edit",
            "data": {"message": message_dto}
        })


async def handle_msg_delete(websocket: WebSocket, user_id: str, data: dict, db: Session):
    """
    Handle msg:delete event.
    Expected data: { conversationId, messageId, deleteForEveryone }
    """
    conversation_id = data.get("conversationId")
    message_id = data.get("messageId")
    delete_for_everyone = data.get("deleteForEveryone", False)
    req_id = data.get("_reqId")
    
    if not all([conversation_id, message_id]):
        await manager.send_to_socket(websocket, {
            "type": "error",
            "reqId": req_id,
            "data": {"code": "INVALID_REQUEST", "message": "conversationId and messageId required"}
        })
        return

    # Verify membership before checking message existence
    if not _is_conversation_member(db, conversation_id, user_id):
        await manager.send_to_socket(websocket, {
            "type": "error",
            "reqId": req_id,
            "data": {"code": "FORBIDDEN", "message": "Not a member"}
        })
        return

    # Check if message exists
    msg = db.query(RTMessageModel).filter(
        RTMessageModel.id == message_id,
        RTMessageModel.conversation_id == conversation_id
    ).first()
    
    if not msg:
        await manager.send_to_socket(websocket, {
            "type": "error",
            "reqId": req_id,
            "data": {"code": "NOT_FOUND", "message": "Message not found"}
        })
        return
    
    if delete_for_everyone:
        if msg.sender_id != user_id:
            await manager.send_to_socket(websocket, {
                "type": "error",
                "reqId": req_id,
                "data": {"code": "FORBIDDEN", "message": "Can only delete your own messages for everyone"}
            })
            return

        files_to_unlink: list[str] = []
        not_found = False
        deleted_at_iso = ""
        message_dto = {}
        member_ids = []
        with immediate_transaction(db):
            target = db.query(RTMessageModel).filter(
                RTMessageModel.id == message_id,
                RTMessageModel.conversation_id == conversation_id
            ).first()
            if not target:
                not_found = True
            else:
                old_attachments = target.attachments_json
                target.deleted_at = datetime.now(timezone.utc)
                target.content = "Tin nhắn đã bị thu hồi"
                target.content_type = "text"
                target.attachments_json = None
                db.query(RTPinnedMessageModel).filter(
                    RTPinnedMessageModel.conversation_id == conversation_id,
                    RTPinnedMessageModel.message_id == message_id,
                ).delete(synchronize_session=False)
                db.flush()

                if isinstance(old_attachments, list):
                    seen_urls: set[str] = set()
                    for att in old_attachments:
                        if not isinstance(att, dict) or not isinstance(att.get("url"), str):
                            continue
                        url = att["url"]
                        if url in seen_urls:
                            continue
                        seen_urls.add(url)
                        match = RT_ATTACHMENT_URL_RE.match(url)
                        if not match:
                            continue
                        filename = match.group(1)
                        rows = db.execute(
                            text(
                                "SELECT attachments_json FROM rt_messages "
                                "WHERE deleted_at IS NULL AND attachments_json LIKE :pat ESCAPE '\\'"
                            ),
                            {"pat": _escape_like(filename)},
                        ).fetchall()
                        still_ref = False
                        for (raw_json,) in rows:
                            if not raw_json:
                                continue
                            try:
                                parsed = json.loads(raw_json) if isinstance(raw_json, str) else raw_json
                            except Exception:
                                continue
                            if isinstance(parsed, list) and any(
                                isinstance(item, dict) and item.get("url") == url for item in parsed
                            ):
                                still_ref = True
                                break
                        if not still_ref:
                            db.query(UploadedFileModel).filter(
                                UploadedFileModel.folder == "rt_files",
                                UploadedFileModel.filename == filename,
                            ).delete(synchronize_session=False)
                            files_to_unlink.append(filename)

                sender = db.query(UserModel).filter(UserModel.id == user_id).first()
                deleted_at_iso = to_utc_iso(target.deleted_at)
                message_dto = {
                    "id": target.id,
                    "conversationId": target.conversation_id,
                    "senderId": target.sender_id,
                    "clientMessageId": target.client_message_id,
                    "content": "Tin nhắn đã bị thu hồi",
                    "contentType": "text",
                    "attachments": None,
                    "createdAt": to_utc_iso(target.created_at),
                    "editedAt": to_utc_iso(target.edited_at),
                    "deletedAt": deleted_at_iso,
                    "senderEmail": sender.email if sender else None,
                    "senderDisplayName": sender.display_name if sender else None,
                    "senderAvatarUrl": sender.avatar_url if sender else None
                }
                member_ids = [
                    m.user_id
                    for m in db.query(RTConversationMemberModel).filter(
                        RTConversationMemberModel.conversation_id == conversation_id
                    ).all()
                ]
                db.flush()

        if not_found:
            await manager.send_to_socket(websocket, {
                "type": "error",
                "reqId": req_id,
                "data": {"code": "NOT_FOUND", "message": "Message not found"}
            })
            return

        rt_files_dir = (DATA_DIR / "uploads" / "rt_files").resolve()
        for filename in files_to_unlink:
            if Path(filename).name != filename:
                continue
            target_path = rt_files_dir / filename
            try:
                if not target_path.is_symlink() and target_path.resolve().parent == rt_files_dir and target_path.is_file():
                    target_path.unlink(missing_ok=True)
            except OSError:
                pass

        await manager.send_to_socket(websocket, {
            "type": "msg:delete:ack",
            "reqId": req_id,
            "data": {
                "conversationId": conversation_id,
                "messageId": message_id,
                "deletedAt": deleted_at_iso
            }
        })

        for member_uid in member_ids:
            await manager.send_to_user(member_uid, {
                "type": "msg:delete",
                "data": {"message": message_dto}
            })
    else:
        await manager.send_to_socket(websocket, {
            "type": "msg:delete:ack",
            "reqId": req_id,
            "data": {
                "conversationId": conversation_id,
                "messageId": message_id,
                "deleteForEveryone": False
            }
        })


async def handle_msg_react(websocket: WebSocket, user_id: str, data: dict, db: Session):
    """
    Handle msg:react event - Add or toggle emoji reaction.
    Expected data: { conversationId, messageId, emoji }
    """
    conversation_id = data.get("conversationId")
    message_id = data.get("messageId")
    emoji = data.get("emoji")
    req_id = data.get("_reqId")
    
    if not all([conversation_id, message_id, emoji]):
        await manager.send_to_socket(websocket, {
            "type": "error",
            "reqId": req_id,
            "data": {"code": "INVALID_REQUEST", "message": "conversationId, messageId, and emoji required"}
        })
        return
    
    # Validate emoji type and length
    if not isinstance(emoji, str) or len(emoji) > 10:
        await manager.send_to_socket(websocket, {
            "type": "error",
            "reqId": req_id,
            "data": {"code": "INVALID_REQUEST", "message": "Emoji must be a string up to 10 chars"}
        })
        return
    
    # Verify membership before checking message existence
    if not _is_conversation_member(db, conversation_id, user_id):
        await manager.send_to_socket(websocket, {
            "type": "error",
            "reqId": req_id,
            "data": {"code": "FORBIDDEN", "message": "Not a member"}
        })
        return

    not_found = False
    action = ""
    member_ids: list[str] = []
    with immediate_transaction(db):
        msg = db.query(RTMessageModel).filter(
            RTMessageModel.id == message_id,
            RTMessageModel.conversation_id == conversation_id,
            RTMessageModel.deleted_at.is_(None),
        ).first()
        if not msg:
            not_found = True
        else:
            existing = db.query(RTMessageReactionModel).filter(
                RTMessageReactionModel.message_id == message_id,
                RTMessageReactionModel.user_id == user_id,
                RTMessageReactionModel.emoji == emoji
            ).first()

            action = "removed" if existing else "added"
            if existing:
                db.delete(existing)
            else:
                reaction = RTMessageReactionModel(
                    message_id=message_id,
                    user_id=user_id,
                    emoji=emoji,
                    created_at=datetime.now(timezone.utc)
                )
                db.add(reaction)
            db.flush()
            member_ids = [
                m.user_id
                for m in db.query(RTConversationMemberModel).filter(
                    RTConversationMemberModel.conversation_id == conversation_id
                ).all()
            ]

    if not_found:
        await manager.send_to_socket(websocket, {
            "type": "error",
            "reqId": req_id,
            "data": {"code": "NOT_FOUND", "message": "Message not found"}
        })
        return
    
    # Send ACK to sender
    await manager.send_to_socket(websocket, {
        "type": "msg:react:ack",
        "reqId": req_id,
        "data": {
            "conversationId": conversation_id,
            "messageId": message_id,
            "emoji": emoji,
            "action": action,
            "userId": user_id
        }
    })
    
    # Broadcast to all members in conversation
    for member_uid in member_ids:
        await manager.send_to_user(member_uid, {
            "type": "msg:react",
            "data": {
                "conversationId": conversation_id,
                "messageId": message_id,
                "emoji": emoji,
                "userId": user_id,
                "action": action,
                "createdAt": to_utc_iso(datetime.now(timezone.utc))
            }
        })


async def handle_conv_sync(websocket: WebSocket, user_id: str, data: dict, db: Session, req_id: str = None):
    """
    Handle conv:sync event.
    Expected data: { conversationId, afterMessageId?, limit? }
    """
    conversation_id = data.get("conversationId")
    after_message_id = data.get("afterMessageId")
    try:
        limit = int(data.get("limit", 50))
    except (TypeError, ValueError):
        limit = 50
    limit = max(1, min(100, limit))
    if not req_id:
        req_id = data.get("_reqId") or data.get("reqId")

    if not conversation_id:
        await manager.send_to_socket(websocket, {
            "type": "error",
            "reqId": req_id,
            "data": {"code": "INVALID_REQUEST", "message": "conversationId required"}
        })
        return

    if not _is_conversation_member(db, conversation_id, user_id):
        await manager.send_to_socket(websocket, {
            "type": "error",
            "reqId": req_id,
            "data": {"code": "FORBIDDEN", "message": "Not a member"}
        })
        return

    query = db.query(RTMessageModel).filter(
        RTMessageModel.conversation_id == conversation_id,
        RTMessageModel.deleted_at.is_(None)
    ).options(joinedload(RTMessageModel.sender))

    if after_message_id:
        after_msg = db.query(RTMessageModel).filter(
            RTMessageModel.id == after_message_id,
            RTMessageModel.conversation_id == conversation_id,
        ).first()
        if after_msg:
            query = query.filter(RTMessageModel.created_at > after_msg.created_at)
    
    query = query.order_by(RTMessageModel.created_at.asc())
    messages = query.limit(limit + 1).all()
    
    has_more = len(messages) > limit
    if has_more:
        messages = messages[:limit]
    
    messages_dto = []
    for msg in messages:
        messages_dto.append({
            "id": msg.id,
            "conversationId": msg.conversation_id,
            "senderId": msg.sender_id,
            "clientMessageId": msg.client_message_id,
            "content": msg.content,
            "contentType": msg.content_type,
            "attachments": msg.attachments_json,
            "createdAt": to_utc_iso(msg.created_at),
            "editedAt": to_utc_iso(msg.edited_at),
            "deletedAt": to_utc_iso(msg.deleted_at),
            "senderEmail": msg.sender.email if msg.sender else None,
            "senderDisplayName": msg.sender.display_name if msg.sender else None,
            "senderAvatarUrl": msg.sender.avatar_url if msg.sender else None
        })
    
    await manager.send_to_socket(websocket, {
        "type": "conv:sync:result",
        "reqId": req_id,
        "data": {
            "conversationId": conversation_id,
            "messages": messages_dto,
            "hasMore": has_more
        }
    })


async def websocket_endpoint(websocket: WebSocket, token: str = Query(...)):
    """
    WebSocket endpoint for realtime chat.
    URL: ws://.../ws/rt?token=<JWT>
    """
    # Validate token & DB user state on handshake
    try:
        payload = verify_token(token)
        if not payload:
            await websocket.close(code=WS_CLOSE_AUTH_EVICT, reason="Invalid token")
            return
        user_id = payload.get("sub")
        exp_val = payload.get("exp")
        if not user_id or not isinstance(exp_val, (int, float)):
            await websocket.close(code=WS_CLOSE_AUTH_EVICT, reason="Invalid token")
            return
        token_exp = float(exp_val)
        raw_tv = payload.get("tv")
        if type(raw_tv) is not int:
            await websocket.close(code=WS_CLOSE_AUTH_EVICT, reason="Invalid token")
            return
        token_tv = raw_tv

        db = SessionLocal()
        try:
            if not _validate_ws_session(db, str(user_id), token_tv, token_exp):
                await websocket.close(code=WS_CLOSE_AUTH_EVICT, reason="Unauthorized")
                return
        finally:
            db.close()
    except Exception as e:
        print(f"[WS] Token validation failed: {e}")
        await websocket.close(code=WS_CLOSE_AUTH_EVICT, reason="Unauthorized")
        return

    user_id = str(user_id)

    # Connect
    await manager.connect(websocket, user_id)

    # Start heartbeat & session re-validation task
    async def heartbeat():
        while True:
            try:
                await asyncio.sleep(30)
                hb_db = SessionLocal()
                try:
                    valid = _validate_ws_session(hb_db, user_id, token_tv, token_exp)
                finally:
                    hb_db.close()
                if not valid:
                    await websocket.close(code=WS_CLOSE_AUTH_EVICT, reason="Session expired or revoked")
                    manager.disconnect(websocket)
                    return
                await manager.send_to_socket(websocket, {"type": "ping"})
            except asyncio.CancelledError:
                return
            except WebSocketDisconnect:
                manager.disconnect(websocket)
                return
            except Exception as e:
                print(f"[WS] Heartbeat error for user {user_id}: {e}")
                try:
                    await websocket.close(code=WS_CLOSE_AUTH_EVICT, reason="Heartbeat validation error")
                except Exception:
                    pass
                manager.disconnect(websocket)
                return

    heartbeat_task = asyncio.create_task(heartbeat())

    try:
        while True:
            data_raw = await websocket.receive_text()
            if len(data_raw.encode("utf-8")) > MAX_WS_FRAME_BYTES:
                await manager.send_to_socket(websocket, {
                    "type": "error",
                    "data": {"code": "PAYLOAD_TOO_LARGE", "message": "Message frame exceeds size limit"}
                })
                continue

            req_id = None
            db = SessionLocal()
            try:
                if not _validate_ws_session(db, user_id, token_tv, token_exp):
                    await websocket.close(code=WS_CLOSE_AUTH_EVICT, reason="Session expired or revoked")
                    return

                data = json.loads(data_raw)
                if not isinstance(data, dict):
                    await manager.send_to_socket(websocket, {
                        "type": "error",
                        "data": {"code": "INVALID_JSON", "message": "Invalid JSON object"}
                    })
                    continue

                event_type = data.get("type")
                req_id = data.get("reqId")
                event_data = data.get("data", {})
                if not isinstance(event_data, dict):
                    event_data = {}

                if event_type == "client:hello":
                    await handle_client_hello(websocket, user_id, event_data, db)
                elif event_type == "conv:join":
                    event_data["_reqId"] = req_id
                    await handle_conv_join(websocket, user_id, event_data, db)
                elif event_type == "msg:send":
                    event_data["_reqId"] = req_id
                    await handle_msg_send(websocket, user_id, event_data, db)
                elif event_type == "msg:edit":
                    event_data["_reqId"] = req_id
                    await handle_msg_edit(websocket, user_id, event_data, db)
                elif event_type == "msg:delete":
                    event_data["_reqId"] = req_id
                    await handle_msg_delete(websocket, user_id, event_data, db)
                elif event_type == "msg:react":
                    event_data["_reqId"] = req_id
                    await handle_msg_react(websocket, user_id, event_data, db)
                elif event_type == "msg:pin":
                    event_data["_reqId"] = req_id
                    await handle_msg_pin(websocket, user_id, event_data, db)
                elif event_type == "msg:unpin":
                    event_data["_reqId"] = req_id
                    await handle_msg_unpin(websocket, user_id, event_data, db)
                elif event_type == "msg:read":
                    event_data["_reqId"] = req_id
                    await handle_msg_read(websocket, user_id, event_data, db)
                elif event_type == "typing":
                    await handle_typing(websocket, user_id, event_data, db)
                elif event_type == "conv:sync":
                    event_data["_reqId"] = req_id
                    await handle_conv_sync(websocket, user_id, event_data, db, req_id=req_id)
                elif event_type == "pong":
                    pass
                else:
                    await manager.send_to_socket(websocket, {
                        "type": "error",
                        "reqId": req_id,
                        "data": {"code": "UNKNOWN_EVENT", "message": f"Unknown event type: {event_type}"}
                    })
            except json.JSONDecodeError:
                await manager.send_to_socket(websocket, {
                    "type": "error",
                    "data": {"code": "INVALID_JSON", "message": "Invalid JSON"}
                })
            except Exception as e:
                print(f"[WS] Error handling event: {e}")
                debug_mode = os.getenv("APP_DEBUG", "false").lower() == "true"
                await manager.send_to_socket(websocket, {
                    "type": "error",
                    "reqId": req_id,
                    "data": {
                        "code": "INTERNAL_ERROR",
                        "message": str(e) if debug_mode else "Internal server error",
                    }
                })
            finally:
                db.close()
    
    except WebSocketDisconnect:
        pass
    except Exception as e:
        print(f"[WS] Connection error: {e}")
    finally:
        heartbeat_task.cancel()
        manager.disconnect(websocket)
