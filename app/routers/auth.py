"""Authentication router -- simple session-based login for the portal."""
import hashlib
import os
import secrets
import time
from typing import Optional

from fastapi import APIRouter, HTTPException, Request, Response
from pydantic import BaseModel

router = APIRouter()

ADMIN_USER = os.environ.get("NULOAD_ADMIN_USER", "admin")
ADMIN_PASS_HASH = hashlib.sha256(
  os.environ.get("NULOAD_ADMIN_PASS", "NuLoad@2026").encode()
).hexdigest()

SESSION_COOKIE = "nuload_session"
SESSION_MAX_AGE = 60 * 60 * 24 * 7

_sessions: dict[str, dict] = {}


def _prune_expired():
  """Remove sessions older than SESSION_MAX_AGE."""
  now = time.time()
  expired = [
    tok for tok, data in _sessions.items()
    if now - data["created"] > SESSION_MAX_AGE
  ]
  for tok in expired:
    _sessions.pop(tok, None)


def get_current_user(request: Request) -> Optional[str]:
  """Extract the authenticated username from the session cookie.

  Returns:
    Username string if authenticated, None otherwise.
  """
  token = request.cookies.get(SESSION_COOKIE)
  if not token:
    return None
  session = _sessions.get(token)
  if not session:
    return None
  if time.time() - session["created"] > SESSION_MAX_AGE:
    _sessions.pop(token, None)
    return None
  return session["user"]


class LoginRequest(BaseModel):
  username: str
  password: str


@router.post("/api/auth/login")
async def login(body: LoginRequest, response: Response):
  """Validate credentials and set a session cookie."""
  _prune_expired()
  pass_hash = hashlib.sha256(body.password.encode()).hexdigest()
  if body.username != ADMIN_USER or pass_hash != ADMIN_PASS_HASH:
    raise HTTPException(status_code=401, detail="Invalid credentials")

  token = secrets.token_hex(32)
  _sessions[token] = {"user": body.username, "created": time.time()}
  response.set_cookie(
    key=SESSION_COOKIE,
    value=token,
    max_age=SESSION_MAX_AGE,
    httponly=True,
    samesite="lax",
  )
  return {"status": "ok", "user": body.username}


@router.post("/api/auth/logout")
async def logout(request: Request, response: Response):
  """Clear the session cookie and invalidate the token."""
  token = request.cookies.get(SESSION_COOKIE)
  if token:
    _sessions.pop(token, None)
  response.delete_cookie(SESSION_COOKIE)
  return {"status": "ok"}


@router.get("/api/auth/check")
async def check_auth(request: Request):
  """Return the current auth status without requiring login."""
  user = get_current_user(request)
  if user:
    return {"authenticated": True, "user": user}
  return {"authenticated": False, "user": None}
