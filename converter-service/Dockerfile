FROM node:20-bookworm-slim

ARG DEBIAN_MIRROR=deb.debian.org
ARG NPM_REGISTRY=https://registry.npmjs.org

# Bootstrap CA certificates over HTTP with Debian signature verification intact.
RUN set -eux; \
    export DEBIAN_FRONTEND=noninteractive; \
    printf 'Acquire::Retries "5";\nAcquire::http::Timeout "30";\nAcquire::https::Timeout "30";\nAcquire::Languages "none";\nAPT::Update::Error-Mode "any";\n' \
        > /etc/apt/apt.conf.d/80-build-network; \
    printf 'Types: deb\nURIs: http://%s/debian\nSuites: bookworm bookworm-updates\nComponents: main\nSigned-By: /usr/share/keyrings/debian-archive-keyring.gpg\n\nTypes: deb\nURIs: http://%s/debian-security\nSuites: bookworm-security\nComponents: main\nSigned-By: /usr/share/keyrings/debian-archive-keyring.gpg\n' \
        "$DEBIAN_MIRROR" "$DEBIAN_MIRROR" > /etc/apt/sources.list.d/debian.sources; \
    apt-get update; \
    apt-get install -y --no-install-recommends ca-certificates; \
    update-ca-certificates; \
    sed -i 's|http://|https://|g' /etc/apt/sources.list.d/debian.sources; \
    apt-get update; \
    apt-get install -y --no-install-recommends \
        fontconfig \
        fonts-arphic-ukai \
        fonts-arphic-uming \
        fonts-crosextra-caladea \
        fonts-crosextra-carlito \
        fonts-croscore \
        fonts-dejavu-core \
        fonts-dejavu-extra \
        fonts-firacode \
        fonts-freefont-ttf \
        fonts-hack \
        fonts-inconsolata \
        fonts-ipafont-gothic \
        fonts-ipafont-mincho \
        fonts-lato \
        fonts-liberation \
        fonts-liberation2 \
        fonts-linuxlibertine \
        fonts-nanum \
        fonts-noto-cjk \
        fonts-noto-color-emoji \
        fonts-noto-core \
        fonts-noto-mono \
        fonts-open-sans \
        fonts-opensymbol \
        fonts-roboto \
        fonts-stix \
        fonts-texgyre \
        fonts-urw-base35 \
        fonts-wqy-microhei \
        fonts-wqy-zenhei \
        libcap2-bin \
        libreoffice-writer-nogui \
        locales \
        poppler-utils \
        python3-uno \
        qpdf \
        tzdata \
        xvfb; \
    sed -i 's/^# *zh_CN.UTF-8 UTF-8/zh_CN.UTF-8 UTF-8/' /etc/locale.gen; \
    locale-gen; \
    ln -snf /usr/share/zoneinfo/Asia/Shanghai /etc/localtime; \
    printf 'Asia/Shanghai\n' > /etc/timezone; \
    fc-cache -f; \
    setcap 'cap_net_bind_service=+ep' /usr/local/bin/node; \
    apt-get clean; \
    rm -rf /var/lib/apt/lists/* /var/cache/apt/archives/*

ENV NODE_ENV=production \
    LANG=zh_CN.UTF-8 \
    LC_ALL=zh_CN.UTF-8 \
    TZ=Asia/Shanghai \
    HOME=/home/node \
    TMPDIR=/tmp \
    PORT=80 \
    DEFAULT_ENGINE=x2t \
    ENABLED_ENGINES=x2t,libreoffice \
    DISPLAY=:99
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --registry="${NPM_REGISTRY}" --no-audit --no-fund \
        --fetch-retries=5 --fetch-retry-mintimeout=10000 --fetch-retry-maxtimeout=60000 \
        --cache=/tmp/npm-cache \
    && npm cache clean --force --cache=/tmp/npm-cache \
    && rm -rf /tmp/npm-cache

COPY --chown=node:node server.js queue.js quality.js office-pool.js render.py docx-text.js docx-text.py legacy-to-docx.py x2t-engine.js layout-tools.js pagination.py rasterize.py docker-entrypoint.sh ./
COPY fonts/ /usr/local/share/fonts/document-fonts/
COPY office-fonts.conf /etc/fonts/conf.d/60-document-fonts.conf
RUN sed -i 's/\r$//' docker-entrypoint.sh \
    && chmod 755 docker-entrypoint.sh \
    && sh -n docker-entrypoint.sh \
    && node --check server.js \
    && node --check queue.js \
    && node --check quality.js \
    && node --check office-pool.js \
    && node --check docx-text.js \
    && node --check x2t-engine.js \
    && node --check layout-tools.js \
    && command -v pdftoppm \
    && command -v pdfinfo \
    && qpdf --version \
    && python3 -c "import uno" \
    && python3 -c "import ast; ast.parse(open('render.py').read())" \
    && python3 -c "import ast; ast.parse(open('docx-text.py').read())" \
    && python3 -c "import ast; ast.parse(open('legacy-to-docx.py').read())" \
    && python3 -c "import ast; ast.parse(open('pagination.py').read())" \
    && python3 -c "import ast; ast.parse(open('rasterize.py').read())" \
    && fc-cache -f \
    && mkdir -p /tmp/jobs /tmp/.X11-unix \
    && chown node:node /tmp/jobs /app \
    && chmod 700 /tmp/jobs \
    && chmod 1777 /tmp /tmp/.X11-unix

USER node
EXPOSE 80
HEALTHCHECK --interval=30s --timeout=3s --start-period=30s CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["sh", "./docker-entrypoint.sh"]
