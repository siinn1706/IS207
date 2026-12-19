"""auth_middleware.py - Authentication and authorization middleware"""

from typing import Optional, List
from fastapi import HTTPException, status, Depends
from fastapi.security import HTTPBearer, HTTPAuthorizationCredentials
from sqlalchemy import text
from sqlalchemy.orm import Session

from .database import get_db, UserModel
from .security import verify_token

security = HTTPBearer(auto_error=False)

# Role permissions mapping
ROLE_PERMISSIONS = {
    'admin': ['*'],  # All permissions
    'manager': [
        'items:read', 'items:write', 'items:delete',
        'suppliers:read', 'suppliers:write', 'suppliers:delete',
        'warehouses:read', 'warehouses:write',
        'stock:read', 'stock:write', 'stock:delete',
        'reports:read',
    ],
    'staff': [
        'items:read',
        'suppliers:read',
        'warehouses:read',
        'stock:read', 'stock:write',
    ],
}


def get_current_user(
    credentials: Optional[HTTPAuthorizationCredentials] = Depends(security),
    db: Session = Depends(get_db)
) -> dict:
    """Get current authenticated user from JWT token"""
    if not credentials:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Authentication required",
            headers={"WWW-Authenticate": "Bearer"},
        )
    
    token = credentials.credentials
    
    # Verify JWT token
    payload = verify_token(token)
    if not payload:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid or expired token",
            headers={"WWW-Authenticate": "Bearer"},
        )
    
    user_id = payload.get("sub")
    if not user_id:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid token payload"
        )
    
    # Get user from database
    user = db.query(UserModel).filter(UserModel.id == user_id).first()
    if not user:
        print(f"[Auth] User not found: user_id={user_id}, token payload={payload}")
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="User not found"
        )
    
    if not user.is_verified:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Account not verified"
        )

    try:
        tv_row = db.execute(
            text("SELECT token_version FROM users WHERE id = :uid"),
            {"uid": user.id},
        ).fetchone()
        db_tv = int(tv_row[0]) if (tv_row and tv_row[0] is not None) else 1
    except Exception:
        db_tv = 1

    token_tv = payload.get("tv")
    if token_tv is None:
        if db_tv > 1:
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail="Token has been revoked",
                headers={"WWW-Authenticate": "Bearer"},
            )
    else:
        try:
            if int(token_tv) != db_tv:
                raise HTTPException(
                    status_code=status.HTTP_401_UNAUTHORIZED,
                    detail="Token has been revoked",
                    headers={"WWW-Authenticate": "Bearer"},
                )
        except (TypeError, ValueError):
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail="Invalid token payload",
                headers={"WWW-Authenticate": "Bearer"},
            )
    
    return {
        "id": user.id,
        "username": user.username,
        "email": user.email,
        "role": user.role
    }


def get_current_user_optional(
    credentials: Optional[HTTPAuthorizationCredentials] = Depends(security),
    db: Session = Depends(get_db)
) -> Optional[dict]:
    """Get current user if token provided, otherwise return None"""
    if not credentials:
        return None
    
    try:
        return get_current_user(credentials, db)
    except HTTPException:
        return None
