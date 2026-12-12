#!/usr/bin/env bash
set -euo pipefail

APP_DIR="${APP_DIR:-$(pwd)}"
LOCK_FILE="${DEPLOY_LOCK_FILE:-/tmp/mockupai-deploy.lock}"
SKIP_NEXT_BUILD="${SKIP_NEXT_BUILD:-0}"
RELEASE_ARCHIVE="${RELEASE_ARCHIVE:-}"
SKIP_CODEX_WEB="${SKIP_CODEX_WEB:-0}"

exec 9>"$LOCK_FILE"
flock 9

cd "$APP_DIR"

if [ "${SKIP_GIT_PULL:-0}" != "1" ]; then
  git pull --ff-only
fi

corepack enable >/dev/null 2>&1 || true
if command -v dnf >/dev/null 2>&1; then
  dnf install -y unzip patch
fi

# Install Real-ESRGAN binary once (non-fatal; falls back cleanly to sharp if Vulkan unavailable)
REALESRGAN_DIR="/opt/realesrgan"
if [ ! -x "$REALESRGAN_DIR/realesrgan-ncnn-vulkan" ]; then
  (
    set +e
    if command -v dnf >/dev/null 2>&1; then
      dnf install -y vulkan-loader mesa-vulkan-drivers >/dev/null 2>&1 || true
    elif command -v apt-get >/dev/null 2>&1; then
      apt-get install -y libvulkan1 mesa-vulkan-drivers unzip >/dev/null 2>&1 || true
    fi
    tmp_zip="/tmp/realesrgan-ncnn-vulkan.zip"
    if curl -fsSL --max-time 60 -o "$tmp_zip" \
      "https://github.com/xinntao/Real-ESRGAN/releases/download/v0.2.5.0/realesrgan-ncnn-vulkan-20220424-ubuntu.zip"; then
      mkdir -p "$REALESRGAN_DIR"
      unzip -qo "$tmp_zip" -d "$REALESRGAN_DIR"
      chmod +x "$REALESRGAN_DIR/realesrgan-ncnn-vulkan" || true
      ln -sf "$REALESRGAN_DIR/realesrgan-ncnn-vulkan" /usr/local/bin/realesrgan-ncnn-vulkan || true
      rm -f "$tmp_zip"
      echo "[deploy] Installed Real-ESRGAN to $REALESRGAN_DIR"
    else
      echo "[deploy] Real-ESRGAN download skipped (will use sharp fallback)"
    fi
  ) || true
fi
if [ "$SKIP_CODEX_WEB" != "1" ]; then
  command -v codex >/dev/null 2>&1 || npm install -g @openai/codex
fi
pnpm install --frozen-lockfile
pnpm db:generate

if [ "${SKIP_MIGRATIONS:-0}" != "1" ]; then
  for attempt in $(seq 1 10); do
    if pnpm db:migrate:deploy; then
      break
    fi
    if [ "$attempt" -eq 10 ]; then
      echo "prisma migrate deploy failed after 10 attempts" >&2
      exit 1
    fi
    echo "Database not ready (attempt $attempt/10), retrying in 5s..."
    sleep 5
  done
fi

if [ "$SKIP_NEXT_BUILD" = "1" ]; then
  if [ -z "$RELEASE_ARCHIVE" ] || [ ! -f "$RELEASE_ARCHIVE" ]; then
    echo "RELEASE_ARCHIVE is required when SKIP_NEXT_BUILD=1" >&2
    exit 1
  fi

  standalone_dir="$APP_DIR/.next/standalone"
  staged_standalone_dir="$APP_DIR/.next/standalone.release"
  previous_standalone_dir="$APP_DIR/.next/standalone.previous"
  rm -rf "$staged_standalone_dir" "$previous_standalone_dir"
  mkdir -p "$staged_standalone_dir"
  tar -xzf "$RELEASE_ARCHIVE" -C "$staged_standalone_dir"
  test -f "$staged_standalone_dir/server.js"

  if [ -d "$standalone_dir" ]; then
    mv "$standalone_dir" "$previous_standalone_dir"
  fi
  mv "$staged_standalone_dir" "$standalone_dir"
  rm -rf "$previous_standalone_dir"
else
  pnpm run build
  cp -r public .next/standalone/
  cp -r .next/static .next/standalone/.next/
  if [ -d ".next/node_modules" ]; then
    mkdir -p .next/standalone/node_modules
    cp -a .next/node_modules/. .next/standalone/node_modules/
  fi
fi
AI_HUB_MANIFEST=".next/standalone/.next/server/app/(authed)/ai-hub/page_client-reference-manifest.js"
if [ -f "$AI_HUB_MANIFEST" ] && ! grep -q '__RSC_MANIFEST\["/ai-hub"\]' "$AI_HUB_MANIFEST"; then
  printf '\nglobalThis.__RSC_MANIFEST["/ai-hub"] = globalThis.__RSC_MANIFEST["/(authed)/ai-hub/page"];\n' >> "$AI_HUB_MANIFEST"
fi

if [ "$SKIP_CODEX_WEB" != "1" ]; then
  CODEX_WEB_DIR="${AI_HUB_CODEX_WEB_DIR:-/root/code/codex-web}"
  CODEX_WEB_REF="${AI_HUB_CODEX_WEB_REF:-https://github.com/tranquoctuyen97/codex-web.git}"
  CODEX_WEB_BRANCH="${AI_HUB_CODEX_WEB_BRANCH:-main}"

  if [ -d "$CODEX_WEB_DIR/.git" ]; then
    git -C "$CODEX_WEB_DIR" fetch origin "$CODEX_WEB_BRANCH"
    git -C "$CODEX_WEB_DIR" checkout "$CODEX_WEB_BRANCH"
    git -C "$CODEX_WEB_DIR" pull --ff-only
  else
    git clone -b "$CODEX_WEB_BRANCH" "$CODEX_WEB_REF" "$CODEX_WEB_DIR"
  fi

  npm --prefix "$CODEX_WEB_DIR" install
  npm --prefix "$CODEX_WEB_DIR" run build:server
  npm --prefix "$CODEX_WEB_DIR" run build:browser
else
  echo "Skipping Codex Web build and reload (SKIP_CODEX_WEB=1)."
fi

pm2 startOrReload ecosystem.config.js --only mockupai --update-env
pm2 startOrReload ecosystem.config.js --only mockupai-ai-hub-gateway --update-env
pm2 startOrReload ecosystem.config.js --only mockupai-worker --update-env
if [ "$SKIP_CODEX_WEB" != "1" ]; then
  pm2 startOrReload ecosystem.config.js --only mockupai-codex --update-env
fi
pm2 save
