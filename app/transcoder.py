import asyncio
import hashlib
import logging
import math
import re
import threading
import time
import os
import shutil
import subprocess
from pathlib import Path
from contextlib import aclosing
from typing import Optional, AsyncIterator

from fastapi.responses import FileResponse, StreamingResponse

from config import settings
import cache

log = logging.getLogger(__name__)


async def _close_async_process(proc: asyncio.subprocess.Process, timeout: float = 3.0) -> None:
    async def _wait_then_stop() -> None:
        try:
            await asyncio.wait_for(proc.wait(), timeout=timeout)
            return
        except asyncio.TimeoutError:
            pass
        except Exception:
            return

        if proc.returncode is None:
            try:
                proc.terminate()
            except Exception:
                pass
            try:
                await asyncio.wait_for(proc.wait(), timeout=1.0)
                return
            except Exception:
                pass

        if proc.returncode is None:
            try:
                proc.kill()
            except Exception:
                pass
            try:
                await asyncio.wait_for(proc.wait(), timeout=1.0)
            except Exception:
                pass

    task = asyncio.create_task(_wait_then_stop())
    try:
        await asyncio.shield(task)
    except asyncio.CancelledError:
        await task
        raise


def _acodec_for(format: str) -> str:
    if format == "opus":
        return "libopus"
    if format in ("aac", "m4a"):
        return "aac"
    if format == "ogg":
        return "libvorbis"
    return "libmp3lame"


def validate_cache_limit(value) -> float:
    """Zero disables caching; any finite positive GB value is accepted."""
    if isinstance(value, bool):
        raise ValueError("Transcoded cache limit must be a non-negative number in GB")
    limit = float(value)
    if not math.isfinite(limit) or limit < 0:
        raise ValueError("Transcoded cache limit must be a non-negative number in GB")
    return limit


class _CachedFileResponse(FileResponse):
    """Pin a cache entry until its response finishes, including failed sends."""
    def __init__(self, owner, path: Path, **kwargs):
        super().__init__(path, **kwargs)
        self._owner = owner
        self._cache_path = path

    async def __call__(self, scope, receive, send):
        try:
            await super().__call__(scope, receive, send)
        finally:
            await self._owner._release(self._cache_path)


class Transcoder:
    """
    Module for transcoding audio files to MP3 with disk caching.
    Saves disk space and ensures browser compatibility.
    """
    
    def __init__(self):
        self.cache_dir = settings.cache_dir / "transcoded"
        self.cache_dir.mkdir(parents=True, exist_ok=True)
        self._locks = {}
        self._warm_tasks: dict[Path, asyncio.Task] = {}
        self._active_paths: dict[Path, int] = {}
        self._cache_guard = threading.RLock()
        self._cleanup_lock = asyncio.Lock()
        self._cleanup_pending = False

    async def cache_limit_gb(self) -> float:
        value = await cache.get_setting("transcoded_cache_max_gb", str(settings.transcoded_cache_max_gb))
        try:
            return validate_cache_limit(value)
        except (ValueError, TypeError, OverflowError):
            return settings.transcoded_cache_max_gb

    def _hold(self, path: Path) -> None:
        with self._cache_guard:
            self._active_paths[path] = self._active_paths.get(path, 0) + 1

    def _pin_cached(self, path: Path) -> bool:
        with self._cache_guard:
            if not path.is_file() or path.is_symlink():
                return False
            # Track use without changing mtime: FileResponse uses it for ETag/If-Range.
            try:
                stat = path.stat()
                os.utime(path, ns=(time.time_ns(), stat.st_mtime_ns))
            except OSError:
                pass
            self._hold(path)
            return True

    async def _release(self, path: Path) -> None:
        with self._cache_guard:
            remaining = self._active_paths.get(path, 0) - 1
            if remaining > 0:
                self._active_paths[path] = remaining
            else:
                self._active_paths.pop(path, None)
        if self._cleanup_pending or self._cleanup_lock.locked():
            await self.clean_cache()

    async def file_response(self, path: Path, **kwargs) -> FileResponse | None:
        if path.parent != self.cache_dir:
            return None
        if await self.cache_limit_gb() <= 0 or not self._pin_cached(path):
            return None
        try:
            return _CachedFileResponse(self, path, **kwargs)
        except BaseException:
            await self._release(path)
            raise

    def _clean_cache_sync(self, max_bytes: int) -> tuple[int, bool]:
        entries = []
        total = removed = 0
        with os.scandir(self.cache_dir) as iterator:
            for entry in iterator:
                if entry.name.endswith(".tmp") or not re.fullmatch(r"[0-9a-f]{32}\.[a-z0-9]+", entry.name):
                    continue
                try:
                    if not entry.is_file(follow_symlinks=False):
                        continue
                    stat = entry.stat(follow_symlinks=False)
                except OSError:
                    continue
                total += stat.st_size
                entries.append((stat.st_atime_ns, Path(entry.path), stat.st_size))
        for atime_ns, path, size in sorted(entries):
            if total <= max_bytes:
                break
            with self._cache_guard:
                if path in self._active_paths:
                    continue
                try:
                    # Do not evict a copy just used after the scan; zero removes all idle copies.
                    if path.is_symlink() or (max_bytes and path.stat().st_atime_ns != atime_ns):
                        continue
                    path.unlink()
                    total -= size
                    removed += 1
                except FileNotFoundError:
                    total -= size
                except OSError:
                    continue
        return removed, total > max_bytes

    async def clean_cache(self) -> int:
        async with self._cleanup_lock:
            try:
                limit = await self.cache_limit_gb()
                unit = 1024 ** 3
                max_bytes = int(limit) * unit + int((limit % 1) * unit)
                removed, self._cleanup_pending = await asyncio.to_thread(self._clean_cache_sync, max_bytes)
                if removed:
                    log.info("Removed %d transcoded cache files (limit %.3g GB)", removed, limit)
                return removed
            except Exception as exc:
                log.warning("Transcoded cache cleanup failed: %s", exc)
                return 0

    def _get_cache_path(self, source_path: Path, format: str = "mp3", bitrate: str = "128k") -> Path:
        """Generates unique cache path based on file path, mtime, and parameters."""
        stat = source_path.stat()
        key = f"{source_path.resolve()}:{stat.st_mtime}:{stat.st_size}:{format}:{bitrate}"
        h = hashlib.md5(key.encode()).hexdigest()
        return self.cache_dir / f"{h}.{format}"

    async def get_transcoded_path(self, source_path: str | Path, format: str = "mp3", bitrate: str = "128k") -> Path:
        """
        Checks cache for file or starts background conversion.
        Returns path to final file.
        """
        src = Path(source_path).resolve()
        if not src.exists():
            raise FileNotFoundError(f"Source file not found: {src}")

        if await self.cache_limit_gb() <= 0:
            raise RuntimeError("Transcoded cache is disabled")
        dst = self._get_cache_path(src, format, bitrate)
        
        if dst.exists():
            return dst

        # Use lock to prevent parallel transcoding of the same file
        if dst not in self._locks:
            self._locks[dst] = asyncio.Lock()
            
        async with self._locks[dst]:
            # Re-check after acquiring lock
            if dst.exists():
                return dst
                
            log.info(f"Transcoding start: {src.name} -> {format} ({bitrate})")
            await self._write_cache(src, dst, format, bitrate)
            return dst

    async def get_remuxed_path(self, source_path: str | Path) -> Path:
        """Audio-only copy without the embedded cover: an APIC picture is a video
        stream to Chrome's demuxer, which then scans ~2.5MB before playback starts."""
        src = Path(source_path).resolve()
        if not src.exists():
            raise FileNotFoundError(f"Source file not found: {src}")
        if await self.cache_limit_gb() <= 0:
            return src
        fmt = src.suffix.lstrip(".").lower() or "mp3"
        dst = self._get_cache_path(src, fmt, "remux")
        if dst.exists():
            return dst
        if dst not in self._locks:
            self._locks[dst] = asyncio.Lock()
        async with self._locks[dst]:
            if dst.exists():
                return dst
            await self._write_cache(src, dst, fmt, "copy", remux=True)
            return dst

    async def _write_cache(self, src: Path, dst: Path, format: str, bitrate: str, *, remux=False) -> None:
        self._hold(dst)
        try:
            if not await self._run_ffmpeg(src, dst, format, bitrate, remux=remux):
                dst.unlink(missing_ok=True)
                raise RuntimeWarning(f"{'Remux' if remux else 'Transcoding'} failed for {src}")
            await self.clean_cache()
        finally:
            await self._release(dst)

    async def remux_response(self, source: Path, *, start_seconds: float = 0.0, **kwargs):
        if await self.cache_limit_gb() > 0:
            path = await self.get_remuxed_path(source)
            response = await self.file_response(path, **kwargs)
            if response is not None:
                return response
        # Keep audio-only remux even when copies cannot be stored on disk.
        args = self._seek_stream_args(source, max(0.0, start_seconds), source.suffix.lstrip("."), "copy",
                                      copy=True, output_seek=False)
        kwargs["headers"] = {**kwargs.get("headers", {}), "Accept-Ranges": "none"}
        return StreamingResponse(self._pipe_ffmpeg(args), **kwargs)

    async def _run_ffmpeg(self, src: Path, dst: Path, format: str, bitrate: str, remux: bool = False) -> bool:
        """Executes conversion process."""
        tmp_dst = dst.with_suffix(".tmp")

        acodec = _acodec_for(format)

        if remux:
            args = [
                settings.ffmpeg_path,
                "-hide_banner", "-loglevel", "error", "-y",
                "-threads", str(settings.ffmpeg_threads),
                "-i", str(src),
                "-map", "0:a",
                "-c:a", "copy",
                "-f", format,
                str(tmp_dst)
            ]
        else:
            args = [
                settings.ffmpeg_path,
                "-hide_banner", "-loglevel", "error", "-y",
                "-threads", str(settings.ffmpeg_threads),
                "-i", str(src),
                "-vn",
                "-acodec", acodec,
                "-ab", bitrate,
                "-ar", "44100",
                "-ac", "2",
                "-f", format if format != "m4a" else "ipod",
                "-map_metadata", "-1",
                str(tmp_dst)
            ]

        try:
            # Try modern async execution
            proc = await asyncio.create_subprocess_exec(
                *args,
                stdout=asyncio.subprocess.DEVNULL,
                stderr=asyncio.subprocess.PIPE
            )
            _, stderr = await proc.communicate()
            
            if proc.returncode == 0:
                os.replace(tmp_dst, dst)
                return True
            else:
                log.error(f"FFmpeg error: {stderr.decode().strip()}")
                if tmp_dst.exists(): tmp_dst.unlink()
                return False
        except NotImplementedError:
            # Fallback for Windows (SelectorEventLoop)
            log.info("Transcoder: using threaded subprocess fallback")
            def _run_sync():
                return subprocess.run(
                    args,
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.PIPE
                )
            
            res = await asyncio.to_thread(_run_sync)
            if res.returncode == 0:
                os.replace(tmp_dst, dst)
                return True
            else:
                log.error(f"FFmpeg sync error: {res.stderr.decode().strip()}")
                if tmp_dst.exists(): tmp_dst.unlink()
                return False
        except Exception as e:
            log.error(f"Transcoder error: {e}")
            if tmp_dst.exists(): tmp_dst.unlink()
            return False

    async def stream_transcoded(self, source_path: str | Path, format: str = "mp3", bitrate: str = "128k") -> AsyncIterator[bytes]:
        """
        Streams file through transcoder.
        """
        sent = False
        try:
            src = Path(source_path).resolve()
            cache_path = self._get_cache_path(src, format, bitrate)

            cache_enabled = await self.cache_limit_gb() > 0
            if cache_enabled and self._pin_cached(cache_path):
                try:
                    with open(cache_path, "rb") as f:
                        while chunk := f.read(64 * 1024):
                            sent = True
                            yield chunk
                finally:
                    await self._release(cache_path)
                return

            # Trigger background cache warmup exactly once per file.
            warm_task = self._warm_tasks.get(cache_path)
            if cache_enabled and (warm_task is None or warm_task.done()):
                async def _warm() -> None:
                    try:
                        await self.get_transcoded_path(src, format, bitrate)
                    except Exception as warm_err:
                        log.debug(f"Warm transcode failed for {src}: {warm_err}")
                    finally:
                        self._warm_tasks.pop(cache_path, None)

                self._warm_tasks[cache_path] = asyncio.create_task(_warm())

            from ingest.streamer import ffmpeg_proxy_stream
            async for chunk in ffmpeg_proxy_stream(str(src), format=format, bitrate=bitrate):
                sent = True
                yield chunk
            return
        except Exception as e:
            log.error(f"Stream transcoded error: {e}")
            # Restarting from scratch after partial output would corrupt the stream
            if sent:
                raise
            # Fall back to direct ffmpeg streaming on error without caching
            from ingest.streamer import ffmpeg_proxy_stream
            async for chunk in ffmpeg_proxy_stream(str(source_path), format=format, bitrate=bitrate):
                yield chunk

    def _seek_stream_args(
        self,
        src: Path,
        start: float,
        format: str,
        bitrate: str,
        *,
        copy: bool,
        output_seek: bool,
    ) -> list[str]:
        """ffmpeg command for a stream that begins at `start`.

        Input seek (-ss before -i) is an index lookup: milliseconds whatever the
        offset. Output seek decodes from zero and drops what precedes the target
        — the slow fallback for demuxers that cannot seek.
        """
        seek = ["-ss", f"{start:.3f}"]
        args = [
            settings.ffmpeg_path,
            "-hide_banner", "-loglevel", "error",
            "-threads", str(settings.ffmpeg_threads),
        ]
        if not output_seek:
            args += seek
        args += ["-i", str(src)]
        if output_seek:
            args += seek
        args += ["-vn"]
        args += ["-acodec", "copy"] if copy else [
            "-acodec", _acodec_for(format),
            "-ab", bitrate,
            "-ar", "44100",
            "-ac", "2",
        ]
        args += [
            "-f", format if format != "m4a" else "ipod",
            "-map_metadata", "-1",
            "pipe:1",
        ]
        return args

    async def _pipe_ffmpeg(self, args: list[str]) -> AsyncIterator[bytes]:
        proc = await asyncio.create_subprocess_exec(
            *args,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL,
        )
        assert proc.stdout is not None
        try:
            while True:
                chunk = await proc.stdout.read(64 * 1024)
                if not chunk:
                    break
                yield chunk
            # ffmpeg dying mid-stream must abort the chunked response,
            # not end it cleanly — clients would cache a truncated track
            rc = await proc.wait()
            if rc != 0:
                raise RuntimeError(f"ffmpeg exited with code {rc}")
        finally:
            if proc.returncode is None:
                await _close_async_process(proc)

    async def stream_transcoded_from(self, source_path: str | Path, start_seconds: float, format: str = "mp3", bitrate: str = "128k") -> AsyncIterator[bytes]:
        src = Path(source_path).resolve()
        start = max(0.0, float(start_seconds or 0.0))
        if start <= 0:
            async for chunk in self.stream_transcoded(src, format, bitrate):
                yield chunk
            return

        # A warm cache already holds the encoded track, so cutting it open is a
        # container operation — no second encode of the same audio.
        cached = self._get_cache_path(src, format, bitrate)
        from_cache = await self.cache_limit_gb() > 0 and self._pin_cached(cached)
        source = cached if from_cache else src

        # A stream answering start= MUST begin at that position: the client
        # already moved its clock there (mediaTimeOffset). Falling back to a
        # stream that starts at zero would desync it silently, so a demuxer
        # that cannot input-seek is retried with output seek instead.
        try:
            last_err: Exception | None = None
            for output_seek in (False, True):
                args = self._seek_stream_args(
                    source, start, format, bitrate, copy=from_cache, output_seek=output_seek
                )
                sent = False
                try:
                    async with aclosing(self._pipe_ffmpeg(args)) as chunks:
                        async for chunk in chunks:
                            sent = True
                            yield chunk
                    return
                except Exception as err:
                    last_err = err
                    log.error(
                        f"Seek stream failed at {start:.3f}s "
                        f"(output_seek={output_seek}, cache={from_cache}): {err}"
                    )
                    if sent:
                        raise
            raise RuntimeError(f"Seeking {src.name} to {start:.3f}s failed: {last_err}")
        finally:
            if from_cache:
                await self._release(cached)

# Singleton
transcoder = Transcoder()
