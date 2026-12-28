"""Turns any input ffmpeg reads into an audio stream, chunk by chunk."""
from __future__ import annotations

import asyncio
import logging
from typing import AsyncIterator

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


async def ffmpeg_proxy_stream(source_url: str, format: str = "mp3", bitrate: str = "128k") -> AsyncIterator[bytes]:
    """
    Reads any input (m3u8/direct) and outputs it in the chosen format and bitrate.
    A byte generator for StreamingResponse.
    """
    from config import settings
    
    acodec = "libmp3lame"
    if format == "opus":
        acodec = "libopus"
    elif format in ("aac", "m4a"):
        acodec = "aac"
    elif format == "ogg":
        acodec = "libvorbis"
        
    args = [
        settings.ffmpeg_path,
        "-hide_banner", "-loglevel", "error",
        "-threads", str(settings.ffmpeg_threads),
        "-i", source_url,
        "-vn",
        "-acodec", acodec,
        "-ab", bitrate,
        "-ar", "44100",
        "-ac", "2",
        "-f", format if format != "m4a" else "ipod",
        "-map_metadata", "-1",
        "pipe:1"
    ]

    try:
        # Try the modern async launch (works on Linux and Windows with ProactorLoop)
        proc = await asyncio.create_subprocess_exec(
            *args,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )

        # Drain stderr into a ring buffer so we can log WHY ffmpeg failed
        # (previously DEVNULL'd, which made remote HLS failures undiagnosable).
        _errtail: list[str] = []

        async def _drain_stderr():
            try:
                while True:
                    line = await proc.stderr.readline()
                    if not line:
                        break
                    _errtail.append(line.decode("utf-8", errors="ignore").rstrip())
                    if len(_errtail) > 20:
                        del _errtail[0]
            except Exception:
                pass

        _err_task = asyncio.create_task(_drain_stderr())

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
                await asyncio.gather(_err_task, return_exceptions=True)
                log.warning("ffmpeg rc=%s for %s\n%s", rc, source_url[:120], "\n".join(_errtail[-12:]))
                raise RuntimeError(f"ffmpeg exited with code {rc}")
        except asyncio.CancelledError:
            raise
        finally:
            _err_task.cancel()
            if proc.returncode is None:
                await _close_async_process(proc)

    except NotImplementedError:
        # Fallback for Windows if the event loop doesn't support subprocesses (SelectorEventLoop)
        log.info("ffmpeg_proxy_stream: NotImplementedError, using threaded subprocess fallback (Path: %s)", settings.ffmpeg_path)
        import subprocess

        def _run_sync():
            return subprocess.Popen(
                args,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE, # Capture errors too
                bufsize=1024*64
            )

        # Run the process in a separate thread to avoid blocking the event loop
        sync_proc = await asyncio.to_thread(_run_sync)
        
        async def _log_stderr():
            if sync_proc.stderr:
                err = await asyncio.to_thread(sync_proc.stderr.read)
                if err:
                    log.warning("ffmpeg error: %s", err.decode('utf-8', errors='ignore'))

        try:
            while True:
                # Read data in chunks via to_thread to avoid blocking the server
                chunk = await asyncio.to_thread(sync_proc.stdout.read, 64 * 1024)
                if not chunk:
                    # If there's no data, check for errors
                    await _log_stderr()
                    break
                yield chunk
            rc = await asyncio.to_thread(sync_proc.wait)
            if rc != 0:
                raise RuntimeError(f"ffmpeg exited with code {rc}")
        except asyncio.CancelledError:
            sync_proc.kill()
            raise
        finally:
            if sync_proc.poll() is None:
                sync_proc.kill()
                sync_proc.wait()
