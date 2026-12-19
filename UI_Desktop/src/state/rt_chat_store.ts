// src/state/rt_chat_store.ts
/**
 * Zustand store for realtime user-to-user chat.
 * Separate from chat_store.ts (which is for chatbot).
 */

import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { rtWSClient, type WSStatus } from '../services/rt_ws_client';
import { apiFetch, BASE_URL, throwApiError } from '../app/api_client';
import { useAuthStore, getSessionGeneration } from './auth_store';
import type { Attachment, ContentType } from '../types/attachment';

let loginLoadTimerId: ReturnType<typeof setTimeout> | null = null;

export function cancelRTChatLoadTimer(): void {
  if (loginLoadTimerId !== null) {
    clearTimeout(loginLoadTimerId);
    loginLoadTimerId = null;
  }
}

// Non-persisted runtime registries for optimistic rollback & typing timers
interface PendingOp {
  reqId: string;
  type: 'send' | 'edit' | 'delete' | 'react' | 'pin' | 'unpin';
  conversationId: string;
  rollback: () => void;
  timerId: ReturnType<typeof setTimeout>;
}

const PENDING_OP_TIMEOUT_MS = 15000;
const pendingOps = new Map<string, PendingOp>();
const typingTimers = new Map<string, ReturnType<typeof setTimeout>>();

function nextReqId(): string {
  return crypto.randomUUID();
}

function registerPendingOp(
  reqId: string,
  type: PendingOp['type'],
  conversationId: string,
  rollback: () => void
): void {
  const existing = pendingOps.get(reqId);
  if (existing) {
    clearTimeout(existing.timerId);
  }
  const gen = getSessionGeneration();
  const timerId = setTimeout(() => {
    const op = pendingOps.get(reqId);
    if (!op) return;
    pendingOps.delete(reqId);
    if (gen === getSessionGeneration()) {
      console.warn(`[RT-Chat] Operation ${op.type} (${reqId}) timed out, rolling back`);
      op.rollback();
    }
  }, PENDING_OP_TIMEOUT_MS);

  pendingOps.set(reqId, { reqId, type, conversationId, rollback, timerId });
}

function resolvePendingOp(reqId?: string): void {
  if (!reqId) return;
  const op = pendingOps.get(reqId);
  if (!op) return;
  clearTimeout(op.timerId);
  pendingOps.delete(reqId);
}

function rollbackPendingOp(reqId?: string): void {
  if (!reqId) return;
  const op = pendingOps.get(reqId);
  if (!op) return;
  clearTimeout(op.timerId);
  pendingOps.delete(reqId);
  op.rollback();
}

function rollbackAllPendingOps(): void {
  const ops = Array.from(pendingOps.values());
  pendingOps.clear();
  for (const op of ops) {
    clearTimeout(op.timerId);
    try {
      op.rollback();
    } catch (e) {
      console.error('[RT-Chat] Failed to rollback pending op:', e);
    }
  }
}

function clearPendingOpsWithoutRollback(): void {
  for (const op of pendingOps.values()) {
    clearTimeout(op.timerId);
  }
  pendingOps.clear();
}

function clearAllTypingTimers(): void {
  for (const timer of typingTimers.values()) {
    clearTimeout(timer);
  }
  typingTimers.clear();
}

function sortMessagesChronologically(messages: MessageUI[]): MessageUI[] {
  return messages
    .map((msg, idx) => ({ msg, idx, ts: Date.parse(msg.createdAt) }))
    .sort((a, b) =>
      !Number.isNaN(a.ts) && !Number.isNaN(b.ts) && a.ts !== b.ts ? a.ts - b.ts : a.idx - b.idx
    )
    .map((entry) => entry.msg);
}

function scrubRecalledLastMessage(conv: ConversationUI, conversationId: string, messageId: string, deletedAt?: string): ConversationUI {
  if (conv.id !== conversationId || conv.lastMessage?.id !== messageId) {
    return conv;
  }
  return {
    ...conv,
    lastMessage: {
      ...conv.lastMessage,
      content: 'Tin nhắn đã bị thu hồi',
      contentType: 'text',
      attachments: undefined,
      deletedAt,
    },
  };
}

export interface MessageReceipt {
  userId: string;
  deliveredAt?: string;
  readAt?: string;
}

export interface MessageReaction {
  userId: string;
  emoji: string;
  createdAt: string;
}

export interface MessageUI {
  id: string;
  conversationId: string;
  senderId: string;
  clientMessageId: string;
  content: string;
  contentType: ContentType;
  attachments?: Attachment[];
  replyToId?: string;
  createdAt: string;
  editedAt?: string;
  deletedAt?: string;
  senderEmail?: string;
  senderDisplayName?: string;
  senderAvatarUrl?: string;
  receipts?: MessageReceipt[];
  reactions?: MessageReaction[];
  status?: 'pending' | 'sent' | 'delivered' | 'read';
}

export interface ConversationMember {
  userId: string;
  role: string;
  joinedAt: string;
  isAccepted: boolean;
  userEmail?: string;
  userDisplayName?: string;
  userAvatarUrl?: string;
}

export interface ConversationUI {
  id: string;
  type: 'direct' | 'group' | 'module';
  title?: string;
  relatedEntityType?: string;
  relatedEntityId?: string;
  createdAt: string;
  updatedAt: string;
  members: ConversationMember[];
  lastMessage?: any;
  unreadCount: number;
}

export interface PresenceInfo {
  isOnline: boolean;
  lastSeenAt?: string;
}

interface RTChatState {
  wsStatus: WSStatus;
  conversations: ConversationUI[];
  pendingConversations: ConversationUI[];
  activeConversationId: string | null;
  messagesByConv: Record<string, MessageUI[]>;
  typingByConv: Record<string, Record<string, boolean>>;
  presenceByUser: Record<string, PresenceInfo>;
  lastReadByConv: Record<string, string>;
  lastSyncByConv: Record<string, string>;
  pinnedMessagesByConv: Record<string, string[]>;
  hiddenMessagesByConv: Record<string, string[]>;

  setWSStatus: (status: WSStatus) => void;
  setActiveConversation: (conversationId: string | null) => void;
  subscribeRooms: (conversationIds?: string[]) => void;
  openConversation: (conversationId: string, forceRefresh?: boolean) => Promise<void>;
  loadConversations: () => Promise<void>;
  loadPendingConversations: () => Promise<void>;
  acceptConversation: (conversationId: string) => Promise<void>;
  rejectConversation: (conversationId: string, deleteHistory?: boolean) => Promise<void>;
  joinConversation: (conversationId: string) => Promise<void>;
  sendMessage: (
    conversationId: string,
    content: string,
    contentType?: MessageUI['contentType'],
    attachments?: any[],
    replyToId?: string
  ) => void;
  editMessage: (conversationId: string, messageId: string, newContent: string) => void;
  deleteMessage: (conversationId: string, messageId: string, deleteForEveryone: boolean) => void;
  hideMessage: (conversationId: string, messageId: string) => void;
  pinMessage: (conversationId: string, messageId: string) => void;
  unpinMessage: (conversationId: string, messageId: string) => void;
  reportMessage: (conversationId: string, messageId: string, reason: string) => void;
  markRead: (conversationId: string, lastReadMessageId: string) => void;
  syncConversation: (conversationId: string, afterMessageId?: string) => void;
  createDirectConversation: (email: string) => Promise<string>;
  uploadFile: (file: File) => Promise<Attachment>;
  toggleReaction: (conversationId: string, messageId: string, emoji: string) => void;

  handleServerHello: (data: any) => void;
  handleMsgAck: (data: any, reqId?: string) => void;
  handleMsgNew: (data: any) => void;
  handleMsgEdit: (data: any) => void;
  handleMsgEditAck: (data: any, reqId?: string) => void;
  handleMsgDelete: (data: any) => void;
  handleMsgDeleteAck: (data: any, reqId?: string) => void;
  handleMsgReact: (data: any) => void;
  handleMsgReactAck: (data: any, reqId?: string) => void;
  handleMsgPinAck: (data: any, reqId?: string) => void;
  handleMsgUnpinAck: (data: any, reqId?: string) => void;
  handleMsgDelivered: (data: any) => void;
  handleMsgRead: (data: any) => void;
  handleTyping: (data: any) => void;
  handleConvSyncResult: (data: any) => void;
  handleConvUpsert: (data: any) => void;
  handleConvRejected: (data: any) => void;
  handleMsgPinned: (data: any) => void;
  handleMsgUnpinned: (data: any) => void;
  handleError: (data: any, reqId?: string) => void;
  loadPinnedMessages: (conversationId: string) => Promise<void>;
  reset: () => void;
}

export const useRTChatStore = create<RTChatState>()(
  persist(
    (set, get) => {
      const setupWSHandlers = () => {
        rtWSClient.on('server:hello', (msg) => get().handleServerHello(msg.data));
        rtWSClient.on('msg:ack', (msg) => get().handleMsgAck(msg.data, msg.reqId));
        rtWSClient.on('msg:new', (msg) => get().handleMsgNew(msg.data));
        rtWSClient.on('msg:edit', (msg) => get().handleMsgEdit(msg.data));
        rtWSClient.on('msg:edit:ack', (msg) => get().handleMsgEditAck(msg.data, msg.reqId));
        rtWSClient.on('msg:delete', (msg) => get().handleMsgDelete(msg.data));
        rtWSClient.on('msg:delete:ack', (msg) => get().handleMsgDeleteAck(msg.data, msg.reqId));
        rtWSClient.on('msg:react', (msg) => get().handleMsgReact(msg.data));
        rtWSClient.on('msg:react:ack', (msg) => get().handleMsgReactAck(msg.data, msg.reqId));
        rtWSClient.on('msg:pin:ack', (msg) => get().handleMsgPinAck(msg.data, msg.reqId));
        rtWSClient.on('msg:unpin:ack', (msg) => get().handleMsgUnpinAck(msg.data, msg.reqId));
        rtWSClient.on('msg:delivered', (msg) => get().handleMsgDelivered(msg.data));
        rtWSClient.on('msg:read', (msg) => get().handleMsgRead(msg.data));
        rtWSClient.on('typing', (msg) => get().handleTyping(msg.data));
        rtWSClient.on('conv:sync:result', (msg) => get().handleConvSyncResult(msg.data));
        rtWSClient.on('conv:upsert', (msg) => get().handleConvUpsert(msg.data));
        rtWSClient.on('conv:rejected', (msg) => get().handleConvRejected(msg.data));
        rtWSClient.on('msg:pinned', (msg) => get().handleMsgPinned(msg.data));
        rtWSClient.on('msg:unpinned', (msg) => get().handleMsgUnpinned(msg.data));
        rtWSClient.on('error', (msg) => get().handleError(msg.data, msg.reqId));

        rtWSClient.on('reconnected', () => {
          if (!useAuthStore.getState().token) return;
          get().subscribeRooms();
          void get().loadConversations();
          void get().loadPendingConversations();
          const activeId = get().activeConversationId;
          if (activeId) {
            void get().openConversation(activeId, true);
          }
        });

        rtWSClient.on('disconnected', () => {
          // If still logged in, roll back unacknowledged optimistic ops; if logged out, reset() clears without rollback
          if (useAuthStore.getState().token) {
            rollbackAllPendingOps();
          } else {
            clearPendingOpsWithoutRollback();
          }
        });

        rtWSClient.onStatusChange((status) => {
          if (status !== get().wsStatus) {
            set({ wsStatus: status });
          }
        });
      };

      setupWSHandlers();

      return {
        wsStatus: rtWSClient.getStatus(),
        conversations: [],
        pendingConversations: [],
        activeConversationId: null,
        messagesByConv: {},
        typingByConv: {},
        presenceByUser: {},
        lastReadByConv: {},
        lastSyncByConv: {},
        pinnedMessagesByConv: {},
        hiddenMessagesByConv: {},

        setWSStatus: (status) => set({ wsStatus: status }),

        setActiveConversation: (conversationId) => set({ activeConversationId: conversationId }),

        subscribeRooms: (conversationIds?: string[]) => {
          const ids = conversationIds ?? get().conversations.map((c) => c.id);
          for (const conversationId of ids) {
            rtWSClient.send({
              type: 'conv:join',
              reqId: nextReqId(),
              data: { conversationId },
            });
          }
        },

        openConversation: async (conversationId: string, forceRefresh: boolean = false) => {
          const gen = getSessionGeneration();
          set({ activeConversationId: conversationId });

          // Subscribe WS room immediately
          rtWSClient.send({
            type: 'conv:join',
            reqId: nextReqId(),
            data: { conversationId },
          });

          // Hydrate history from REST API when cache is empty or explicitly refreshing
          const currentMessages = get().messagesByConv[conversationId];
          const hasCache = currentMessages && currentMessages.length > 0;
          let newestServerMsg: MessageUI | null = null;

          if (!hasCache || forceRefresh) {
            try {
              const response = await apiFetch(
                `${BASE_URL}/rt/conversations/${conversationId}/messages?limit=50`
              );
              if (gen !== getSessionGeneration()) return;

              if (response.ok) {
                const data = await response.json();
                if (gen !== getSessionGeneration()) return;
                const messages: MessageUI[] = data.messages || [];
                const sortedMessages = sortMessagesChronologically(messages);
                newestServerMsg = sortedMessages.length > 0 ? sortedMessages[sortedMessages.length - 1] : null;
                const hiddenSet = new Set(get().hiddenMessagesByConv[conversationId] || []);
                const visibleServer = sortedMessages.filter((msg) => !hiddenSet.has(msg.id));

                set((state) => {
                  const existing = state.messagesByConv[conversationId] || [];
                  const serverIds = new Set(sortedMessages.map((m) => m.id));
                  const serverClientIds = new Set(
                    sortedMessages.map((m) => m.clientMessageId).filter(Boolean)
                  );
                  const extras = existing.filter((m) => {
                    if (hiddenSet.has(m.id)) return false;
                    if (serverIds.has(m.id)) return false;
                    if (m.clientMessageId && serverClientIds.has(m.clientMessageId)) return false;
                    return forceRefresh ? m.status === 'pending' : true;
                  });
                  const merged = sortMessagesChronologically([...visibleServer, ...extras]);

                  return {
                    messagesByConv: {
                      ...state.messagesByConv,
                      [conversationId]: merged,
                    },
                    lastSyncByConv: newestServerMsg
                      ? {
                          ...state.lastSyncByConv,
                          [conversationId]: newestServerMsg.id,
                        }
                      : state.lastSyncByConv,
                  };
                });
              }
            } catch (e) {
              console.error('[RT-Chat] Failed to hydrate history:', e);
            }
          }

          if (gen !== getSessionGeneration()) return;

          // Load persisted pinned messages & incremental sync only for the opened conversation
          get().loadPinnedMessages(conversationId);
          get().syncConversation(conversationId);

          // Reset unread count and mark latest message read only if user is still viewing this room
          set((state) => ({
            conversations: state.conversations.map((conv) =>
              conv.id === conversationId ? { ...conv, unreadCount: 0 } : conv
            ),
          }));

          const loadedMessages = get().messagesByConv[conversationId];
          const readAnchor =
            newestServerMsg ??
            (loadedMessages && loadedMessages.length > 0
              ? loadedMessages[loadedMessages.length - 1]
              : null);
          if (get().activeConversationId === conversationId && readAnchor) {
            const currentUserId = useAuthStore.getState().user?.id;
            if (readAnchor.senderId !== currentUserId) {
              get().markRead(conversationId, readAnchor.id);
            }
          }
        },

        loadConversations: async () => {
          const gen = getSessionGeneration();
          try {
            const response = await apiFetch(`${BASE_URL}/rt/conversations`);
            if (gen !== getSessionGeneration()) return;

            if (!response.ok) {
              await throwApiError(response, 'Failed to load conversations');
            }

            const data: ConversationUI[] = await response.json();
            if (gen !== getSessionGeneration()) return;
            set({ conversations: data });

            // Subscribe WS rooms without loading histories or auto-marking conversations read
            get().subscribeRooms(data.map((c) => c.id));
          } catch (e) {
            console.error('[RT-Chat] Failed to load conversations:', e);
          }
        },

        loadPendingConversations: async () => {
          const gen = getSessionGeneration();
          try {
            const response = await apiFetch(`${BASE_URL}/rt/conversations/pending`);
            if (gen !== getSessionGeneration()) return;

            if (!response.ok) {
              await throwApiError(response, 'Failed to load pending conversations');
            }

            const data: ConversationUI[] = await response.json();
            if (gen !== getSessionGeneration()) return;
            set({ pendingConversations: data });
          } catch (e) {
            console.error('[RT-Chat] Failed to load pending conversations:', e);
          }
        },

        acceptConversation: async (conversationId: string) => {
          const gen = getSessionGeneration();
          try {
            const response = await apiFetch(
              `${BASE_URL}/rt/conversations/${conversationId}/accept`,
              { method: 'POST' }
            );
            if (gen !== getSessionGeneration()) return;

            if (!response.ok) {
              await throwApiError(response, 'Failed to accept conversation');
            }

            const pending = get().pendingConversations;
            const conv = pending.find((c) => c.id === conversationId);

            if (conv) {
              set((state) => ({
                pendingConversations: state.pendingConversations.filter(
                  (c) => c.id !== conversationId
                ),
                conversations: state.conversations.some((c) => c.id === conversationId)
                  ? state.conversations
                  : [...state.conversations, conv],
              }));

              get().subscribeRooms([conversationId]);
            }
          } catch (e) {
            console.error('[RT-Chat] Failed to accept conversation:', e);
            throw e;
          }
        },

        rejectConversation: async (conversationId: string, deleteHistory: boolean = false) => {
          const gen = getSessionGeneration();
          try {
            const response = await apiFetch(
              `${BASE_URL}/rt/conversations/${conversationId}/reject`,
              {
                method: 'POST',
                body: JSON.stringify({ delete_history: deleteHistory }),
              }
            );
            if (gen !== getSessionGeneration()) return;

            if (!response.ok) {
              await throwApiError(response, 'Failed to reject conversation');
            }

            set((state) => {
              const nextPending = state.pendingConversations.filter(
                (c) => c.id !== conversationId
              );
              if (deleteHistory) {
                const { [conversationId]: _removed, ...rest } = state.messagesByConv;
                return { pendingConversations: nextPending, messagesByConv: rest };
              }
              return { pendingConversations: nextPending };
            });
          } catch (e) {
            console.error('[RT-Chat] Failed to reject conversation:', e);
            throw e;
          }
        },

        joinConversation: async (conversationId: string) => {
          await get().openConversation(conversationId);
        },

        sendMessage: (conversationId, content, contentType = 'text', attachments, replyToId) => {
          const currentUser = useAuthStore.getState().user;
          if (!currentUser) {
            console.error('[RT-Chat] Cannot send message: no current user');
            return;
          }

          const reqId = nextReqId();
          const clientMessageId = reqId;
          const createdAtClient = new Date().toISOString();

          const prevConv = get().conversations.find((c) => c.id === conversationId);
          const prevLastMessage = prevConv?.lastMessage;
          const prevUpdatedAt = prevConv?.updatedAt;

          const optimisticMsg: MessageUI = {
            id: clientMessageId,
            conversationId,
            senderId: currentUser.id,
            clientMessageId,
            content,
            contentType,
            attachments,
            replyToId,
            createdAt: createdAtClient,
            senderEmail: currentUser.email,
            senderDisplayName: currentUser.display_name,
            senderAvatarUrl: currentUser.avatar_url,
            status: 'pending',
          };

          set((state) => {
            const updatedConversations = state.conversations
              .map((conv) => {
                if (conv.id === conversationId) {
                  return {
                    ...conv,
                    lastMessage: {
                      id: clientMessageId,
                      content,
                      senderId: currentUser.id,
                      createdAt: createdAtClient,
                    },
                    updatedAt: createdAtClient,
                  };
                }
                return conv;
              })
              .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));

            return {
              conversations: updatedConversations,
              messagesByConv: {
                ...state.messagesByConv,
                [conversationId]: [...(state.messagesByConv[conversationId] || []), optimisticMsg],
              },
            };
          });

          registerPendingOp(reqId, 'send', conversationId, () => {
            set((state) => ({
              messagesByConv: {
                ...state.messagesByConv,
                [conversationId]: (state.messagesByConv[conversationId] || []).filter(
                  (m) => m.clientMessageId !== clientMessageId && m.id !== clientMessageId
                ),
              },
              conversations: state.conversations.map((conv) =>
                conv.id === conversationId && conv.lastMessage?.id === clientMessageId
                  ? {
                      ...conv,
                      lastMessage: prevLastMessage,
                      updatedAt: prevUpdatedAt ?? conv.updatedAt,
                    }
                  : conv
              ),
            }));
          });

          rtWSClient.send({
            type: 'msg:send',
            reqId,
            data: {
              conversationId,
              clientMessageId,
              content,
              contentType,
              attachments,
              replyToId,
              createdAtClient,
            },
          });
        },

        editMessage: (conversationId, messageId, newContent) => {
          const prevMessages = get().messagesByConv[conversationId] || [];
          const prevMsg = prevMessages.find((m) => m.id === messageId);
          if (!prevMsg) return;

          const reqId = nextReqId();
          const prevContent = prevMsg.content;
          const prevEditedAt = prevMsg.editedAt;

          set((state) => ({
            messagesByConv: {
              ...state.messagesByConv,
              [conversationId]: (state.messagesByConv[conversationId] || []).map((msg) =>
                msg.id === messageId
                  ? { ...msg, content: newContent, editedAt: new Date().toISOString() }
                  : msg
              ),
            },
          }));

          registerPendingOp(reqId, 'edit', conversationId, () => {
            set((state) => ({
              messagesByConv: {
                ...state.messagesByConv,
                [conversationId]: (state.messagesByConv[conversationId] || []).map((msg) =>
                  msg.id === messageId
                    ? { ...msg, content: prevContent, editedAt: prevEditedAt }
                    : msg
                ),
              },
            }));
          });

          rtWSClient.send({
            type: 'msg:edit',
            reqId,
            data: {
              conversationId,
              messageId,
              content: newContent,
            },
          });
        },

        deleteMessage: (conversationId, messageId, deleteForEveryone) => {
          if (!deleteForEveryone) {
            get().hideMessage(conversationId, messageId);
            return;
          }

          const prevMessages = get().messagesByConv[conversationId] || [];
          const prevMsg = prevMessages.find((m) => m.id === messageId);
          if (!prevMsg) return;

          const reqId = nextReqId();
          const prevContent = prevMsg.content;
          const prevDeletedAt = prevMsg.deletedAt;
          const prevContentType = prevMsg.contentType;
          const prevAttachments = prevMsg.attachments;
          const prevPinned = get().pinnedMessagesByConv[conversationId] || [];
          const prevConvLastMsg = get().conversations.find((c) => c.id === conversationId)?.lastMessage;
          const prevPendingLastMsg = get().pendingConversations.find((c) => c.id === conversationId)?.lastMessage;
          const optimisticDeletedAt = new Date().toISOString();

          set((state) => ({
            messagesByConv: {
              ...state.messagesByConv,
              [conversationId]: (state.messagesByConv[conversationId] || []).map((msg) =>
                msg.id === messageId
                  ? {
                      ...msg,
                      deletedAt: optimisticDeletedAt,
                      content: 'Tin nhắn đã bị thu hồi',
                      contentType: 'text',
                      attachments: undefined,
                    }
                  : msg
              ),
            },
            pinnedMessagesByConv: {
              ...state.pinnedMessagesByConv,
              [conversationId]: (state.pinnedMessagesByConv[conversationId] || []).filter(
                (pinnedId) => pinnedId !== messageId
              ),
            },
            conversations: state.conversations.map((conv) =>
              scrubRecalledLastMessage(conv, conversationId, messageId, optimisticDeletedAt)
            ),
            pendingConversations: state.pendingConversations.map((conv) =>
              scrubRecalledLastMessage(conv, conversationId, messageId, optimisticDeletedAt)
            ),
          }));

          registerPendingOp(reqId, 'delete', conversationId, () => {
            set((state) => ({
              messagesByConv: {
                ...state.messagesByConv,
                [conversationId]: (state.messagesByConv[conversationId] || []).map((msg) =>
                  msg.id === messageId
                    ? {
                        ...msg,
                        content: prevContent,
                        deletedAt: prevDeletedAt,
                        contentType: prevContentType,
                        attachments: prevAttachments,
                      }
                    : msg
                ),
              },
              pinnedMessagesByConv: {
                ...state.pinnedMessagesByConv,
                [conversationId]: prevPinned,
              },
              conversations: state.conversations.map((conv) =>
                conv.id === conversationId && conv.lastMessage?.id === messageId && prevConvLastMsg
                  ? { ...conv, lastMessage: prevConvLastMsg }
                  : conv
              ),
              pendingConversations: state.pendingConversations.map((conv) =>
                conv.id === conversationId && conv.lastMessage?.id === messageId && prevPendingLastMsg
                  ? { ...conv, lastMessage: prevPendingLastMsg }
                  : conv
              ),
            }));
          });

          rtWSClient.send({
            type: 'msg:delete',
            reqId,
            data: {
              conversationId,
              messageId,
              deleteForEveryone: true,
            },
          });
        },

        hideMessage: (conversationId, messageId) => {
          set((state) => {
            const messages = state.messagesByConv[conversationId] || [];
            const hiddenMessages = state.hiddenMessagesByConv[conversationId] || [];
            return {
              messagesByConv: {
                ...state.messagesByConv,
                [conversationId]: messages.filter((msg) => msg.id !== messageId),
              },
              hiddenMessagesByConv: {
                ...state.hiddenMessagesByConv,
                [conversationId]: hiddenMessages.includes(messageId)
                  ? hiddenMessages
                  : [...hiddenMessages, messageId],
              },
            };
          });
        },

        toggleReaction: (conversationId, messageId, emoji) => {
          const currentUser = useAuthStore.getState().user;
          if (!currentUser) {
            console.error('[RT-Chat] Cannot react: no current user');
            return;
          }

          const prevMessages = get().messagesByConv[conversationId] || [];
          const targetMsg = prevMessages.find((m) => m.id === messageId);
          const prevReactions = targetMsg?.reactions ? [...targetMsg.reactions] : [];
          const reqId = nextReqId();

          set((state) => {
            const messages = state.messagesByConv[conversationId] || [];
            const updatedMessages = messages.map((msg) => {
              if (msg.id === messageId) {
                let reactions = msg.reactions || [];
                const existingIndex = reactions.findIndex(
                  (r) => r.userId === currentUser.id && r.emoji === emoji
                );

                if (existingIndex >= 0) {
                  reactions = reactions.filter((_, i) => i !== existingIndex);
                } else {
                  reactions = [
                    ...reactions,
                    {
                      userId: currentUser.id,
                      emoji,
                      createdAt: new Date().toISOString(),
                    },
                  ];
                }

                return { ...msg, reactions };
              }
              return msg;
            });

            return {
              messagesByConv: {
                ...state.messagesByConv,
                [conversationId]: updatedMessages,
              },
            };
          });

          registerPendingOp(reqId, 'react', conversationId, () => {
            set((state) => ({
              messagesByConv: {
                ...state.messagesByConv,
                [conversationId]: (state.messagesByConv[conversationId] || []).map((msg) =>
                  msg.id === messageId ? { ...msg, reactions: prevReactions } : msg
                ),
              },
            }));
          });

          rtWSClient.send({
            type: 'msg:react',
            reqId,
            data: {
              conversationId,
              messageId,
              emoji,
            },
          });
        },

        pinMessage: (conversationId, messageId) => {
          const currentPinned = get().pinnedMessagesByConv[conversationId] || [];
          if (currentPinned.includes(messageId)) return;

          const reqId = nextReqId();
          const prevPinned = [...currentPinned];

          set((state) => ({
            pinnedMessagesByConv: {
              ...state.pinnedMessagesByConv,
              [conversationId]: [...(state.pinnedMessagesByConv[conversationId] || []), messageId],
            },
          }));

          registerPendingOp(reqId, 'pin', conversationId, () => {
            set((state) => ({
              pinnedMessagesByConv: {
                ...state.pinnedMessagesByConv,
                [conversationId]: prevPinned,
              },
            }));
          });

          rtWSClient.send({
            type: 'msg:pin',
            reqId,
            data: { conversationId, messageId },
          });
        },

        unpinMessage: (conversationId, messageId) => {
          const prevPinned = [...(get().pinnedMessagesByConv[conversationId] || [])];
          const reqId = nextReqId();

          set((state) => {
            const currentPinned = state.pinnedMessagesByConv[conversationId] || [];
            return {
              pinnedMessagesByConv: {
                ...state.pinnedMessagesByConv,
                [conversationId]: currentPinned.filter((id) => id !== messageId),
              },
            };
          });

          registerPendingOp(reqId, 'unpin', conversationId, () => {
            set((state) => ({
              pinnedMessagesByConv: {
                ...state.pinnedMessagesByConv,
                [conversationId]: prevPinned,
              },
            }));
          });

          rtWSClient.send({
            type: 'msg:unpin',
            reqId,
            data: { conversationId, messageId },
          });
        },

        loadPinnedMessages: async (conversationId: string) => {
          const gen = getSessionGeneration();
          try {
            const response = await apiFetch(
              `${BASE_URL}/rt/conversations/${conversationId}/pinned`
            );
            if (gen !== getSessionGeneration()) return;

            if (response.ok) {
              const data = await response.json();
              if (gen !== getSessionGeneration()) return;
              const pinnedIds = (data || []).map((p: { messageId: string }) => p.messageId);

              set((state) => ({
                pinnedMessagesByConv: {
                  ...state.pinnedMessagesByConv,
                  [conversationId]: pinnedIds,
                },
              }));
            }
          } catch (e) {
            console.error('[RT-Chat] Failed to load pinned messages:', e);
          }
        },

        reportMessage: (_conversationId, messageId, reason) => {
          console.log('[RT-Chat] Reporting message:', messageId, 'Reason:', reason);
          alert(`Đã báo cáo tin nhắn: ${reason}`);
        },

        markRead: (conversationId, lastReadMessageId) => {
          rtWSClient.send({
            type: 'msg:read',
            reqId: nextReqId(),
            data: { conversationId, lastReadMessageId },
          });

          set((state) => ({
            lastReadByConv: {
              ...state.lastReadByConv,
              [conversationId]: lastReadMessageId,
            },
            conversations: state.conversations.map((conv) =>
              conv.id === conversationId ? { ...conv, unreadCount: 0 } : conv
            ),
          }));
        },

        syncConversation: (conversationId, afterMessageId) => {
          rtWSClient.send({
            type: 'conv:sync',
            reqId: nextReqId(),
            data: {
              conversationId,
              afterMessageId: afterMessageId || get().lastSyncByConv[conversationId],
              limit: 50,
            },
          });
        },

        createDirectConversation: async (email: string): Promise<string> => {
          const response = await apiFetch(`${BASE_URL}/rt/conversations/direct`, {
            method: 'POST',
            body: JSON.stringify({ email }),
          });

          if (!response.ok) {
            await throwApiError(response, 'Failed to create conversation');
          }

          const data = await response.json();
          await get().loadConversations();
          return data.conversation_id;
        },

        uploadFile: async (file: File): Promise<Attachment> => {
          const formData = new FormData();
          formData.append('file', file);

          const response = await apiFetch(`${BASE_URL}/rt/files`, {
            method: 'POST',
            body: formData,
          });

          if (!response.ok) {
            await throwApiError(response, 'Failed to upload file');
          }

          return (await response.json()) as Attachment;
        },

        handleServerHello: (_data) => {
          // Handshake acknowledged
        },

        handleMsgAck: (data, reqId) => {
          const { conversationId, clientMessageId, serverMessageId, createdAtServer } = data || {};
          resolvePendingOp(reqId || clientMessageId);
          if (!conversationId || !serverMessageId) return;

          set((state) => {
            const messages = state.messagesByConv[conversationId] || [];
            const alreadyHasServerMsg = messages.some(
              (m) => m.id === serverMessageId && m.clientMessageId !== clientMessageId
            );
            const updatedMessages = alreadyHasServerMsg
              ? messages.filter((m) => m.clientMessageId !== clientMessageId)
              : messages.map((msg) => {
                  if (msg.clientMessageId === clientMessageId || msg.id === clientMessageId) {
                    return {
                      ...msg,
                      id: serverMessageId,
                      createdAt: createdAtServer || msg.createdAt,
                      status: 'sent' as const,
                    };
                  }
                  return msg;
                });

            const pinnedMessages = state.pinnedMessagesByConv[conversationId] || [];
            const updatedPinned = pinnedMessages.map((id) =>
              id === clientMessageId ? serverMessageId : id
            );

            const updatedConversations = state.conversations
              .map((conv) => {
                if (conv.id === conversationId && conv.lastMessage?.id === clientMessageId) {
                  return {
                    ...conv,
                    lastMessage: {
                      ...conv.lastMessage,
                      id: serverMessageId,
                      createdAt: createdAtServer || conv.lastMessage.createdAt,
                    },
                    updatedAt: createdAtServer || conv.updatedAt,
                  };
                }
                return conv;
              })
              .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));

            return {
              messagesByConv: {
                ...state.messagesByConv,
                [conversationId]: updatedMessages,
              },
              pinnedMessagesByConv: {
                ...state.pinnedMessagesByConv,
                [conversationId]: updatedPinned,
              },
              conversations: updatedConversations,
            };
          });
        },

        handleMsgNew: (data) => {
          const message = data?.message;
          if (!message) return;
          const currentUser = useAuthStore.getState().user;

          set((state) => {
            const messages = state.messagesByConv[message.conversationId] || [];
            const existingIdx = messages.findIndex(
              (m) =>
                m.id === message.id ||
                (Boolean(message.clientMessageId) && m.clientMessageId === message.clientMessageId)
            );

            let nextMessages: MessageUI[];
            if (existingIdx >= 0) {
              // Replace optimistic message in place when server broadcast arrives before ACK
              nextMessages = messages.map((m, idx) =>
                idx === existingIdx
                  ? {
                      ...m,
                      ...message,
                      status: message.senderId === currentUser?.id ? 'sent' : 'delivered',
                    }
                  : m
              );
            } else {
              nextMessages = [...messages, { ...message, status: 'delivered' }];
            }

            const isFromOther = message.senderId !== currentUser?.id;
            const isViewingRoom = state.activeConversationId === message.conversationId;
            const updatedConversations = state.conversations
              .map((conv) => {
                if (conv.id === message.conversationId) {
                  return {
                    ...conv,
                    lastMessage: {
                      id: message.id,
                      content: message.content,
                      senderId: message.senderId,
                      contentType: message.contentType,
                      attachments: message.attachments,
                      createdAt: message.createdAt,
                    },
                    unreadCount:
                      isFromOther && !isViewingRoom && existingIdx < 0
                        ? (conv.unreadCount || 0) + 1
                        : conv.unreadCount,
                    updatedAt: message.createdAt,
                  };
                }
                return conv;
              })
              .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));

            return {
              messagesByConv: {
                ...state.messagesByConv,
                [message.conversationId]: nextMessages,
              },
              conversations: updatedConversations,
            };
          });
        },

        handleMsgEdit: (data) => {
          const message = data?.message;
          if (!message) return;

          const { id, conversationId, content, editedAt } = message;

          set((state) => {
            const messages = state.messagesByConv[conversationId] || [];
            const updatedMessages = messages.map((msg) =>
              msg.id === id ? { ...msg, content, editedAt } : msg
            );

            const updatedConversations = state.conversations.map((conv) => {
              if (conv.id === conversationId && conv.lastMessage?.id === id) {
                return {
                  ...conv,
                  lastMessage: {
                    ...conv.lastMessage,
                    content,
                    editedAt,
                  },
                };
              }
              return conv;
            });

            return {
              messagesByConv: {
                ...state.messagesByConv,
                [conversationId]: updatedMessages,
              },
              conversations: updatedConversations,
            };
          });
        },

        handleMsgEditAck: (_data, reqId) => {
          resolvePendingOp(reqId);
        },

        handleMsgDelete: (data) => {
          const message = data?.message;
          if (!message) return;

          const { id, conversationId, deletedAt } = message;

          set((state) => {
            const messages = state.messagesByConv[conversationId] || [];
            const updatedMessages = messages.map((msg) =>
              msg.id === id
                ? {
                    ...msg,
                    deletedAt,
                    content: 'Tin nhắn đã bị thu hồi',
                    contentType: 'text' as ContentType,
                    attachments: undefined,
                  }
                : msg
            );

            const updatedConversations = state.conversations.map((conv) =>
              scrubRecalledLastMessage(conv, conversationId, id, deletedAt)
            );
            const updatedPending = state.pendingConversations.map((conv) =>
              scrubRecalledLastMessage(conv, conversationId, id, deletedAt)
            );
            const existingPinned = state.pinnedMessagesByConv[conversationId] || [];

            return {
              messagesByConv: {
                ...state.messagesByConv,
                [conversationId]: updatedMessages,
              },
              pinnedMessagesByConv: {
                ...state.pinnedMessagesByConv,
                [conversationId]: existingPinned.filter((pinnedId) => pinnedId !== id),
              },
              conversations: updatedConversations,
              pendingConversations: updatedPending,
            };
          });
        },

        handleMsgDeleteAck: (_data, reqId) => {
          resolvePendingOp(reqId);
        },

        handleMsgReact: (data) => {
          const { conversationId, messageId, emoji, userId, action, createdAt } = data || {};
          if (!conversationId || !messageId) return;

          set((state) => {
            const messages = state.messagesByConv[conversationId] || [];
            const updatedMessages = messages.map((msg) => {
              if (msg.id === messageId) {
                let reactions = msg.reactions || [];

                if (action === 'added') {
                  const exists = reactions.some(
                    (r) => r.userId === userId && r.emoji === emoji
                  );
                  if (!exists) {
                    reactions = [...reactions, { userId, emoji, createdAt }];
                  }
                } else if (action === 'removed') {
                  reactions = reactions.filter(
                    (r) => !(r.userId === userId && r.emoji === emoji)
                  );
                }

                return { ...msg, reactions };
              }
              return msg;
            });

            return {
              messagesByConv: {
                ...state.messagesByConv,
                [conversationId]: updatedMessages,
              },
            };
          });
        },

        handleMsgReactAck: (_data, reqId) => {
          resolvePendingOp(reqId);
        },

        handleMsgPinAck: (_data, reqId) => {
          resolvePendingOp(reqId);
        },

        handleMsgUnpinAck: (_data, reqId) => {
          resolvePendingOp(reqId);
        },

        handleMsgDelivered: (data) => {
          const { conversationId, messageId, userId, deliveredAt } = data || {};
          if (!conversationId || !messageId) return;

          set((state) => {
            const messages = state.messagesByConv[conversationId] || [];
            const updatedMessages = messages.map((msg) => {
              if (msg.id === messageId) {
                const receipts = msg.receipts || [];
                const updatedReceipts = receipts.map((r) =>
                  r.userId === userId ? { ...r, deliveredAt } : r
                );

                if (!updatedReceipts.find((r) => r.userId === userId)) {
                  updatedReceipts.push({ userId, deliveredAt });
                }

                return {
                  ...msg,
                  receipts: updatedReceipts,
                  status: 'delivered' as const,
                };
              }
              return msg;
            });

            return {
              messagesByConv: {
                ...state.messagesByConv,
                [conversationId]: updatedMessages,
              },
            };
          });
        },

        handleMsgRead: (data) => {
          const { conversationId, messageId, userId, readAt } = data || {};
          if (!conversationId || !messageId) return;

          set((state) => {
            const messages = state.messagesByConv[conversationId] || [];
            const updatedMessages = messages.map((msg) => {
              if (msg.id === messageId) {
                const receipts = msg.receipts || [];
                const updatedReceipts = receipts.map((r) =>
                  r.userId === userId ? { ...r, readAt } : r
                );

                if (!updatedReceipts.find((r) => r.userId === userId)) {
                  updatedReceipts.push({ userId, readAt });
                }

                return {
                  ...msg,
                  receipts: updatedReceipts,
                  status: 'read' as const,
                };
              }
              return msg;
            });

            return {
              messagesByConv: {
                ...state.messagesByConv,
                [conversationId]: updatedMessages,
              },
            };
          });
        },

        handleTyping: (data) => {
          const { conversationId, userId, isTyping } = data || {};
          if (!conversationId || !userId) return;

          const timerKey = `${conversationId}:${userId}`;
          const prevTimer = typingTimers.get(timerKey);
          if (prevTimer) {
            clearTimeout(prevTimer);
            typingTimers.delete(timerKey);
          }

          if (!isTyping) {
            set((state) => {
              const typing = { ...(state.typingByConv[conversationId] || {}) };
              delete typing[userId];
              return {
                typingByConv: {
                  ...state.typingByConv,
                  [conversationId]: typing,
                },
              };
            });
            return;
          }

          set((state) => ({
            typingByConv: {
              ...state.typingByConv,
              [conversationId]: {
                ...(state.typingByConv[conversationId] || {}),
                [userId]: true,
              },
            },
          }));

          const timerId = setTimeout(() => {
            typingTimers.delete(timerKey);
            set((state) => {
              const typing = { ...(state.typingByConv[conversationId] || {}) };
              delete typing[userId];
              return {
                typingByConv: {
                  ...state.typingByConv,
                  [conversationId]: typing,
                },
              };
            });
          }, 3000);

          typingTimers.set(timerKey, timerId);
        },

        handleConvSyncResult: (data) => {
          const { conversationId, messages } = data || {};
          if (!conversationId || !Array.isArray(messages)) return;

          set((state) => {
            const existing = state.messagesByConv[conversationId] || [];
            const hiddenIds = state.hiddenMessagesByConv[conversationId] || [];
            const merged = [...existing];

            for (const msg of messages) {
              if (hiddenIds.includes(msg.id)) continue;

              const matchIdx = merged.findIndex(
                (m) =>
                  m.id === msg.id ||
                  (Boolean(msg.clientMessageId) && m.clientMessageId === msg.clientMessageId)
              );

              if (matchIdx >= 0) {
                merged[matchIdx] = { ...merged[matchIdx], ...msg };
              } else {
                merged.push(msg);
              }
            }

            merged.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));

            const lastMsg = messages[messages.length - 1];
            const newLastSync = lastMsg ? lastMsg.id : state.lastSyncByConv[conversationId];

            return {
              messagesByConv: {
                ...state.messagesByConv,
                [conversationId]: merged,
              },
              lastSyncByConv: {
                ...state.lastSyncByConv,
                [conversationId]: newLastSync,
              },
            };
          });
        },

        handleError: (data, reqId) => {
          console.error('[RT-Chat] Error:', JSON.stringify(data, null, 2));
          const targetReqId = reqId || data?.reqId;
          if (targetReqId) {
            rollbackPendingOp(targetReqId);
          }
        },

        handleConvUpsert: (data) => {
          const conv = data?.conversation as ConversationUI | undefined;
          if (!conv) return;

          set((state) => {
            const currentUserId = useAuthStore.getState().user?.id;
            const myMember = conv.members.find((m) => m.userId === currentUserId);
            const isPending = myMember && !myMember.isAccepted;

            if (isPending) {
              const existing = state.pendingConversations.findIndex((c) => c.id === conv.id);
              if (existing >= 0) {
                const updated = [...state.pendingConversations];
                updated[existing] = conv;
                return { pendingConversations: updated };
              }
              return { pendingConversations: [conv, ...state.pendingConversations] };
            }

            const existing = state.conversations.findIndex((c) => c.id === conv.id);
            if (existing >= 0) {
              const updated = [...state.conversations];
              updated[existing] = conv;
              return { conversations: updated };
            }
            return { conversations: [conv, ...state.conversations] };
          });
        },

        handleConvRejected: (data) => {
          const { conversationId, rejectedBy } = data || {};
          if (!conversationId) return;

          set((state) => ({
            conversations: state.conversations.filter((c) => c.id !== conversationId),
            pendingConversations: state.pendingConversations.filter(
              (c) => c.id !== conversationId
            ),
          }));

          if (typeof window !== 'undefined') {
            window.dispatchEvent(
              new CustomEvent('rt:conversation:rejected', {
                detail: { conversationId, rejectedBy },
              })
            );
          }
        },

        handleMsgPinned: (data) => {
          const { conversationId, messageId } = data || {};
          if (!conversationId || !messageId) return;

          set((state) => {
            const currentPinned = state.pinnedMessagesByConv[conversationId] || [];
            if (currentPinned.includes(messageId)) return state;

            return {
              pinnedMessagesByConv: {
                ...state.pinnedMessagesByConv,
                [conversationId]: [...currentPinned, messageId],
              },
            };
          });
        },

        handleMsgUnpinned: (data) => {
          const { conversationId, messageId } = data || {};
          if (!conversationId || !messageId) return;

          set((state) => {
            const currentPinned = state.pinnedMessagesByConv[conversationId] || [];
            return {
              pinnedMessagesByConv: {
                ...state.pinnedMessagesByConv,
                [conversationId]: currentPinned.filter((id) => id !== messageId),
              },
            };
          });
        },

        reset: () => {
          cancelRTChatLoadTimer();
          clearPendingOpsWithoutRollback();
          clearAllTypingTimers();
          set({
            wsStatus: 'closed',
            conversations: [],
            pendingConversations: [],
            activeConversationId: null,
            messagesByConv: {},
            typingByConv: {},
            presenceByUser: {},
            lastReadByConv: {},
            lastSyncByConv: {},
            pinnedMessagesByConv: {},
            hiddenMessagesByConv: {},
          });
        },
      };
    },
    {
      name: 'rt-chat-storage',
      partialize: (state) => ({
        lastReadByConv: state.lastReadByConv,
        lastSyncByConv: state.lastSyncByConv,
        hiddenMessagesByConv: state.hiddenMessagesByConv,
      }),
    }
  )
);

// Auto-load conversations when authenticated user identity changes
useAuthStore.subscribe((state, prevState) => {
  if (state.user?.id === prevState.user?.id) return;
  cancelRTChatLoadTimer();

  if (state.user && state.token) {
    const gen = getSessionGeneration();
    loginLoadTimerId = setTimeout(() => {
      loginLoadTimerId = null;
      if (gen !== getSessionGeneration()) return;
      if (!useAuthStore.getState().token) return;
      useRTChatStore.getState().loadConversations();
    }, 1000);
  }
});
