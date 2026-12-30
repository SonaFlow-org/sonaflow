# Stage 1: Minify static assets
FROM node:alpine AS assets-builder
WORKDIR /build
# Keep tool installation independent of frequently changing JS/CSS/HTML.
RUN npm install -g esbuild html-minifier-terser
COPY static ./static
RUN find static -name "*.js" ! -name "*.min.js" -exec sh -c 'esbuild "$1" --minify --allow-overwrite --outfile="$1"' _ {} \;
RUN find static -name "*.css" ! -name "*.min.css" -exec sh -c 'esbuild "$1" --minify --allow-overwrite --outfile="$1"' _ {} \;
# Keep attribute quotes: main.py _inject_version matches exact quoted asset paths
RUN find static -name "*.html" -exec sh -c 'html-minifier-terser --collapse-whitespace --remove-comments --minify-css true --minify-js true -o "$1.tmp" "$1" && mv "$1.tmp" "$1"' _ {} \;

# Stage 2: Tag tool. Built from source on purpose — no third-party binary is
# ever downloaded into the image, and the tag library stays out of the app.
FROM rust:1-slim-bookworm AS tagtool-builder
WORKDIR /build
COPY tagtool-src/Cargo.toml tagtool-src/Cargo.lock ./
COPY tagtool-src/src ./src
RUN cargo build --release --locked

# Stage 3: Final image
FROM python:3.14-slim

# bumped daily by CI so the upgrade layer is rebuilt at most once a day
ARG CACHE_DAY=0

RUN echo "upgrade for ${CACHE_DAY}" \
    && apt-get update && apt-get upgrade -y \
    && apt-get install -y --no-install-recommends \
        ffmpeg \
        curl \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Dependencies. pip itself stays working (the app runs `pip install` for the on-demand
# LLM and plugin packages), so only what Trivy misreads as installed packages is removed: the
# setuptools/wheel metadata, the ensurepip wheels and pip's SBOM.
# requirements-plugins.txt exists only in the full image context: CI writes the pip deps
# of the plugins it ships there (scripts/bundle_plugins.py), installed in this cached layer.
COPY requirements*.txt ./
RUN pip install --no-cache-dir --upgrade pip "setuptools>=84.1.0" \
    && pip install --no-cache-dir -r requirements.txt \
    && if [ -f requirements-plugins.txt ]; then pip install --no-cache-dir -r requirements-plugins.txt; fi \
    && SITE="$(python -c 'import site; print(site.getsitepackages()[0])')" \
    && rm -rf "$SITE"/setuptools-*.dist-info "$SITE"/wheel-*.dist-info \
    && rm -f /usr/local/lib/python3*/ensurepip/_bundled/*.whl \
    && rm -f "$SITE"/pip/_vendor/bom.cdx.json

# Copy the application code
COPY . .
# The license client (native module, built from PaidToWallet/sdk/license). There are wheels for x86-64
# and arm64: on another architecture the free build works, a key cannot be entered.
RUN if [ -d pkgs ]; then \
        { pip install --no-cache-dir --no-index --find-links pkgs paidtowallet-license || case "$(uname -m)" in x86_64|aarch64) false;; esac; } \
        && rm -rf pkgs; \
    fi
# Replace static assets with the minified version
COPY --from=assets-builder /build/static ./static
# Sits next to the app, where config.BASE_DIR looks for it (same rule as ffmpeg)
COPY --from=tagtool-builder /build/target/release/tagtool ./tagtool

# Optional bytecode-only image: -OO drops comments/docstrings, sources are removed
ARG STRIP_SOURCE=0
RUN if [ "$STRIP_SOURCE" = "1" ]; then \
        python -OO -m compileall -b -q . \
        && find . -type f -name "*.py" -delete \
        && find . -type d -name "__pycache__" -prune -exec rm -rf {} + ; \
    fi

# Deterministic build identity: CI passes --build-arg GIT_SHA=$(git rev-parse --short HEAD).
# No git binary in the slim image, so the SHA must be baked here, not read at runtime.
ARG GIT_SHA=""
ENV SONAFLOW_BUILD=$GIT_SHA

ENV PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    AI_ON_DEMAND=true \
    DOWNLOADS_DIR=/data/downloads \
    CACHE_DIR=/data/cache \
    LOGS_DIR=/data/logs

EXPOSE 8000
CMD ["uvicorn", "main:app", "--host", "0.0.0.0", "--port", "8000", \
     "--proxy-headers", "--timeout-keep-alive", "75"]
