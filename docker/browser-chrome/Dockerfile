# Browser Worker Dockerfile
# Based on johnymoo/chrome-novnc-docker
# Chrome + Xvfb + noVNC for browser automation with CDP support

FROM ubuntu:22.04

LABEL maintainer="OPS Automation"
LABEL description="Chrome + Xvfb + noVNC for browser automation"

# Prevent interactive prompts during build
ENV DEBIAN_FRONTEND=noninteractive
ENV DISPLAY=:99
ENV SCREEN_WIDTH=1920
ENV SCREEN_HEIGHT=1080
ENV SCREEN_DEPTH=24

# Use Aliyun mirrors for better connectivity across arm64/x64 Ubuntu base images.
RUN if [ -f /etc/apt/sources.list ]; then \
      sed -i 's|http://ports.ubuntu.com/ubuntu-ports|http://mirrors.aliyun.com/ubuntu-ports|g' /etc/apt/sources.list && \
      sed -i 's|http://archive.ubuntu.com/ubuntu|http://mirrors.aliyun.com/ubuntu|g' /etc/apt/sources.list && \
      sed -i 's|http://security.ubuntu.com/ubuntu|http://mirrors.aliyun.com/ubuntu|g' /etc/apt/sources.list; \
    fi && \
    if [ -f /etc/apt/sources.list.d/ubuntu.sources ]; then \
      sed -i 's|http://ports.ubuntu.com/ubuntu-ports|http://mirrors.aliyun.com/ubuntu-ports|g' /etc/apt/sources.list.d/ubuntu.sources && \
      sed -i 's|http://archive.ubuntu.com/ubuntu|http://mirrors.aliyun.com/ubuntu|g' /etc/apt/sources.list.d/ubuntu.sources && \
      sed -i 's|http://security.ubuntu.com/ubuntu|http://mirrors.aliyun.com/ubuntu|g' /etc/apt/sources.list.d/ubuntu.sources; \
    fi

RUN apt-get update && apt-get install -y --no-install-recommends \
    # X11 and display
    xvfb \
    x11-utils \
    x11vnc \
    xdotool \
    fluxbox \
    # noVNC and websockify
    novnc \
    websockify \
    # Chrome dependencies (minimal runtime set)
    curl \
    ca-certificates \
    fonts-liberation \
    libappindicator3-1 \
    libasound2 \
    libatk-bridge2.0-0 \
    libatk1.0-0 \
    libc6 \
    libcairo2 \
    libcups2 \
    libdbus-1-3 \
    libexpat1 \
    libfontconfig1 \
    libgbm1 \
    libgcc1 \
    libglib2.0-0 \
    libgtk-3-0 \
    libnspr4 \
    libnss3 \
    libpango-1.0-0 \
    libpangocairo-1.0-0 \
    libstdc++6 \
    libx11-6 \
    libx11-xcb1 \
    libxcb1 \
    libxcomposite1 \
    libxcursor1 \
    libxdamage1 \
    libxext6 \
    libxfixes3 \
    libxi6 \
    libxrandr2 \
    libxrender1 \
    libxss1 \
    libxtst6 \
    # Chinese fonts support
    fonts-noto-cjk \
    # Utils
    python3 \
    python3-pip \
    procps \
    gosu \
    socat \
    && apt-get clean \
    && rm -rf /var/lib/apt/lists/* /tmp/* /var/tmp/*

# Install Python Playwright for AI control mode (use China mirror)
RUN pip3 config set global.index-url https://pypi.tuna.tsinghua.edu.cn/simple && \
    pip3 install --no-cache-dir playwright && \
    python3 -m playwright install chromium && \
    python3 -c "from playwright.sync_api import sync_playwright; print('Playwright Python OK')"

# Expose Chromium binary installed by Python Playwright at /opt/chromium
RUN CHROMIUM_DIR=$(ls -d /root/.cache/ms-playwright/chromium-* 2>/dev/null | head -1) && \
    test -n "$CHROMIUM_DIR" && \
    mv "${CHROMIUM_DIR}" /opt/chromium && \
    CHROME_BIN=$(find /opt/chromium -type f -name "chrome" | head -1) && \
    test -n "$CHROME_BIN" && \
    ln -sf "$CHROME_BIN" /opt/chromium/chrome && \
    ln -sf /opt/chromium/chrome /usr/bin/google-chrome && \
    chmod +x "$CHROME_BIN" /opt/chromium/chrome && \
    chmod -R a+rx /opt/chromium && \
    ln -sf /opt/chromium /root/.cache/ms-playwright/chromium-$(basename "${CHROMIUM_DIR}" | sed 's/chromium-//') && \
    rm -rf /root/.cache/pip /tmp/*

# Create non-root user for Chrome and required directories
RUN useradd -m -s /bin/bash chrome \
    && mkdir -p /home/chrome/downloads /tmp/.X11-unix /tmp/codegen /scripts \
    && chown -R chrome:chrome /home/chrome \
    && chmod 1777 /tmp/.X11-unix

# Copy startup and runtime scripts
COPY --chmod=755 docker/browser-chrome/scripts/start.sh /start.sh
COPY --chmod=755 docker/browser-chrome/scripts/start-recorder.sh /start-recorder.sh
COPY --chmod=755 docker/browser-chrome/scripts/entrypoint.sh /entrypoint.sh
COPY --chmod=755 docker/browser-chrome/scripts/healthcheck.sh /healthcheck.sh
COPY --chmod=755 docker/browser-chrome/scripts/codegen-api.py /scripts/codegen-api.py
COPY docker/browser-chrome/scripts/codegen_runtime.py /scripts/codegen_runtime.py
COPY docker/browser-chrome/scripts/codegen_ai_control.py /scripts/codegen_ai_control.py

# Expose ports
# 8080 - noVNC web interface
# 5900 - VNC server
# 9222 - Chrome DevTools Protocol
# 3011 - Codegen API
EXPOSE 8080 5900 9222 3011

# Health check (mode-aware: checks CDP and conditional noVNC / Codegen)
HEALTHCHECK --interval=30s --timeout=10s --start-period=60s --retries=3 \
    CMD /healthcheck.sh || exit 1

# Set working directory
WORKDIR /home/chrome

# Start services (running as root to handle setup, entrypoint will switch to chrome user)
ENTRYPOINT ["/entrypoint.sh"]
CMD ["/start.sh"]
