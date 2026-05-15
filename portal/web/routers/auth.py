"""Authentication router -- DB-backed session login for the portal."""
import hashlib
import os
import secrets
import time
from typing import Optional

from fastapi import APIRouter, HTTPException, Request, Response
from pydantic import BaseModel

from portal.shared.db import get_db

router = APIRouter()

ADMIN_USER = os.environ.get("NULOAD_ADMIN_USER", "admin")
ADMIN_PASS_HASH = hashlib.sha256(
  os.environ.get("NULOAD_ADMIN_PASS", "NuLoad@2026").encode()
).hexdigest()

SESSION_COOKIE = "nuload_session"
SESSION_MAX_AGE = 60 * 60 * 24 * 7


def _prune_expired():
  """Remove sessions older than SESSION_MAX_AGE."""
  cutoff = time.time() - SESSION_MAX_AGE
  try:
    with get_db() as conn:
      conn.execute(
        "DELETE FROM sessions WHERE created_at < ?", (cutoff,)
      )
  except Exception:
    pass


def get_current_user(request: Request) -> Optional[str]:
  """Extract the authenticated username from the session cookie.

  Returns:
    Username string if authenticated, None otherwise.
  """
  token = request.cookies.get(SESSION_COOKIE)
  if not token:
    return None
  try:
    with get_db() as conn:
      row = conn.execute(
        "SELECT username, created_at FROM sessions "
        "WHERE token = ?", (token,)
      ).fetchone()
    if not row:
      return None
    if time.time() - row["created_at"] > SESSION_MAX_AGE:
      with get_db() as conn:
        conn.execute(
          "DELETE FROM sessions WHERE token = ?", (token,)
        )
      return None
    return row["username"]
  except Exception:
    return None


class LoginRequest(BaseModel):
  """Login credentials."""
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
  with get_db() as conn:
    conn.execute(
      "INSERT INTO sessions (token, username, created_at) "
      "VALUES (?, ?, ?)",
      (token, body.username, time.time()),
    )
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
    try:
      with get_db() as conn:
        conn.execute(
          "DELETE FROM sessions WHERE token = ?", (token,)
        )
    except Exception:
      pass
  response.delete_cookie(SESSION_COOKIE)
  return {"status": "ok"}


@router.get("/api/auth/check")
async def check_auth(request: Request):
  """Return the current auth status without requiring login."""
  user = get_current_user(request)
  if user:
    return {"authenticated": True, "user": user}
  return {"authenticated": False, "user": None}
