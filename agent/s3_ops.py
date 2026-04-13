"""Individual S3 operation implementations.

Each function takes a boto3 S3 client, bucket name, and relevant
parameters. Returns True on success, raises on failure.
"""
from __future__ import annotations

import io
import os
import random
import string


def random_key(prefix: str, length: int = 16) -> str:
  """Generate a random object key with a given prefix."""
  suffix = "".join(
    random.choices(string.ascii_lowercase + string.digits, k=length)
  )
  return f"{prefix}{suffix}"


def random_payload(min_bytes: int, max_bytes: int) -> io.BytesIO:
  """Generate a random in-memory payload within the size range."""
  size = random.randint(min_bytes, max_bytes)
  return io.BytesIO(os.urandom(size))


def put_object(
  client, bucket: str, key: str,
  min_bytes: int, max_bytes: int,
) -> dict:
  """Upload a random object to the bucket.

  Returns:
    Dict with 'key' and 'size' of the uploaded object.
  """
  body = random_payload(min_bytes, max_bytes)
  size = body.getbuffer().nbytes
  client.put_object(Bucket=bucket, Key=key, Body=body)
  return {"key": key, "size": size}


def get_object(client, bucket: str, key: str) -> dict:
  """Download an object and read its body.

  Returns:
    Dict with 'key' and 'size' of bytes read.
  """
  resp = client.get_object(Bucket=bucket, Key=key)
  try:
    data = resp["Body"].read()
    return {"key": key, "size": len(data)}
  finally:
    resp["Body"].close()


def head_object(client, bucket: str, key: str) -> dict:
  """Retrieve object metadata only.

  Returns:
    Dict with 'key' and 'content_length'.
  """
  resp = client.head_object(Bucket=bucket, Key=key)
  return {"key": key, "content_length": resp.get("ContentLength", 0)}


def copy_object(
  client, bucket: str, src_key: str, dst_key: str,
) -> dict:
  """Copy an object within the same bucket.

  Returns:
    Dict with 'src' and 'dst' keys.
  """
  client.copy_object(
    Bucket=bucket,
    CopySource={"Bucket": bucket, "Key": src_key},
    Key=dst_key,
  )
  return {"src": src_key, "dst": dst_key}


def list_objects(
  client, bucket: str, prefix: str, max_keys: int = 100,
) -> dict:
  """List objects under a prefix.

  Returns:
    Dict with 'count' of keys returned.
  """
  resp = client.list_objects_v2(
    Bucket=bucket, Prefix=prefix, MaxKeys=max_keys,
  )
  count = resp.get("KeyCount", 0)
  return {"count": count}


def delete_object(client, bucket: str, key: str) -> dict:
  """Delete a single object.

  Returns:
    Dict with the 'key' deleted.
  """
  client.delete_object(Bucket=bucket, Key=key)
  return {"key": key}


def multipart_upload(
  client, bucket: str, key: str,
  min_bytes: int, max_bytes: int,
  chunk_bytes: int = 10485760,
) -> dict:
  """Perform a multipart upload of a random payload.

  Returns:
    Dict with 'key', 'size', and 'parts' count.
  """
  total_size = random.randint(min_bytes, max_bytes)
  mpu = client.create_multipart_upload(Bucket=bucket, Key=key)
  upload_id = mpu["UploadId"]

  parts = []
  uploaded = 0
  part_num = 1

  try:
    while uploaded < total_size:
      remaining = total_size - uploaded
      this_chunk = min(chunk_bytes, remaining)
      body = io.BytesIO(os.urandom(this_chunk))
      resp = client.upload_part(
        Bucket=bucket, Key=key,
        UploadId=upload_id, PartNumber=part_num,
        Body=body,
      )
      parts.append({
        "PartNumber": part_num,
        "ETag": resp["ETag"],
      })
      uploaded += this_chunk
      part_num += 1

    client.complete_multipart_upload(
      Bucket=bucket, Key=key,
      UploadId=upload_id,
      MultipartUpload={"Parts": parts},
    )
  except Exception:
    client.abort_multipart_upload(
      Bucket=bucket, Key=key, UploadId=upload_id,
    )
    raise

  return {"key": key, "size": total_size, "parts": len(parts)}
