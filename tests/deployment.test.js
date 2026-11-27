const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const service = path.join(__dirname, '..', 'converter-service');
const read = (name) => fs.readFileSync(path.join(service, name), 'utf8');

test('converter production dependencies are locked without parent directory links', () => {
  const manifest = JSON.parse(read('package.json'));
  const lock = JSON.parse(read('package-lock.json'));
  assert.deepEqual(lock.packages[''].dependencies, manifest.dependencies);
  assert.equal(manifest.private, true);
  assert.deepEqual(manifest.dependencies, { express: '5.2.1' });
  for (const [name, pkg] of Object.entries(lock.packages)) {
    assert.ok(name === '' || name.startsWith('node_modules/'), `External lock entry: ${name}`);
    assert.notEqual(pkg.link, true, `Linked dependency: ${name}`);
    if (pkg.resolved) assert.ok(pkg.resolved.startsWith('https://'), `Non-registry dependency: ${name}`);
  }
});

test('each cloud function can install its locked dependencies without the parent project', () => {
  for (const name of ['api', 'convert', 'cleanExpired']) {
    const root = path.join(__dirname, '..', 'cloudfunctions', name);
    const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    const lock = JSON.parse(fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8'));
    assert.deepEqual(lock.packages[''].dependencies, manifest.dependencies);
    assert.equal(manifest.dependencies['qing-word2pdf'], undefined);
    assert.equal(manifest.dependencies['wx-server-sdk'], '4.0.2');
    if (name === 'convert') assert.equal(manifest.dependencies.axios, '1.20.0');
    for (const [key, pkg] of Object.entries(lock.packages)) {
      assert.ok(key === '' || key.startsWith('node_modules/'), `${name}: External lock entry: ${key}`);
      assert.notEqual(pkg.link, true, `${name}: Linked dependency: ${key}`);
      if (pkg.resolved) assert.ok(pkg.resolved.startsWith('https://'), `${name}: Non-registry dependency: ${key}`);
    }
  }
});

test('Docker build context contains every copied production file', () => {
  const dockerfile = read('Dockerfile');
  const copyInstructions = dockerfile.split(/\r?\n/).filter((line) => line.startsWith('COPY '));
  const copied = copyInstructions.flatMap((line) => line.split(/\s+/).slice(1, -1)
    .filter((word) => !word.startsWith('--')));
  assert.deepEqual(copied.sort(), [
    'docker-entrypoint.sh', 'docx-text.js', 'docx-text.py', 'fonts/', 'layout-tools.js', 'legacy-to-docx.py',
    'office-fonts.conf', 'office-pool.js', 'package-lock.json', 'package.json', 'pagination.py', 'quality.js',
    'queue.js', 'rasterize.py', 'render.py', 'server.js', 'x2t-engine.js'
  ]);
  for (const name of copied) {
    const stat = fs.statSync(path.join(service, name));
    assert.ok(name.endsWith('/') ? stat.isDirectory() : stat.isFile());
  }
  assert.match(dockerfile, /^FROM node:20-bookworm-slim$/m);
  assert.match(dockerfile, /^USER node$/m);
  assert.match(dockerfile, /chmod 1777 \/tmp \/tmp\/\.X11-unix/);
  assert.match(dockerfile, /setcap 'cap_net_bind_service=\+ep' \/usr\/local\/bin\/node/);
  assert.match(dockerfile, /^CMD \["sh", "\.\/docker-entrypoint\.sh"\]$/m);
  assert.doesNotMatch(dockerfile, /--allow-unauthenticated|trusted=yes|Verify-Peer.*false|strict-ssl.*false/);
});

test('Docker installs required system packages after bootstrapping CA certificates', () => {
  const dockerfile = read('Dockerfile');
  for (const name of [
    'fontconfig', 'fonts-arphic-ukai', 'fonts-arphic-uming', 'fonts-crosextra-caladea', 'fonts-crosextra-carlito',
    'fonts-croscore', 'fonts-dejavu-core', 'fonts-dejavu-extra', 'fonts-firacode', 'fonts-freefont-ttf', 'fonts-hack',
    'fonts-inconsolata', 'fonts-ipafont-gothic', 'fonts-ipafont-mincho', 'fonts-lato', 'fonts-liberation',
    'fonts-liberation2', 'fonts-linuxlibertine', 'fonts-nanum', 'fonts-noto-cjk', 'fonts-noto-color-emoji',
    'fonts-noto-core', 'fonts-noto-mono', 'fonts-open-sans', 'fonts-opensymbol', 'fonts-roboto', 'fonts-stix',
    'fonts-texgyre', 'fonts-urw-base35', 'fonts-wqy-microhei', 'fonts-wqy-zenhei',
    'libcap2-bin', 'libreoffice-writer-nogui', 'locales', 'poppler-utils', 'python3-uno', 'qpdf', 'tzdata', 'xvfb'
  ]) {
    assert.ok(dockerfile.split(/\r?\n/).some((line) => line.trim() === `${name} \\`
      || line.trim() === `${name}; \\`), `Missing system package: ${name}`);
  }
  const certificates = dockerfile.indexOf('apt-get install -y --no-install-recommends ca-certificates');
  const https = dockerfile.indexOf("sed -i 's|http://|https://|g'");
  const office = dockerfile.indexOf('        libreoffice-writer-nogui');
  assert.ok(certificates >= 0 && certificates < https && https < office);
  assert.match(dockerfile, /Signed-By: \/usr\/share\/keyrings\/debian-archive-keyring\.gpg/);
  assert.match(dockerfile, /Acquire::Retries "5"/);
  assert.match(dockerfile, /apt-get clean/);
  assert.match(dockerfile, /rm -rf \/var\/lib\/apt\/lists\/\*/);
  assert.match(dockerfile, /npm cache clean --force --cache=\/tmp\/npm-cache/);
});

test('Docker preserves the cloud-hosting locale, timezone, port and display', () => {
  const dockerfile = read('Dockerfile');
  for (const value of ['LANG=zh_CN.UTF-8', 'TZ=Asia/Shanghai', 'PORT=80', 'DISPLAY=:99']) {
    assert.ok(dockerfile.includes(value), `Missing environment value: ${value}`);
  }
  assert.match(dockerfile, /locale-gen/);
  assert.match(dockerfile, /^EXPOSE 80$/m);
  assert.match(dockerfile, /^HEALTHCHECK .*\/health/m);
});

test('the production image defaults to primary x2t with LibreOffice enabled for fallback', () => {
  const dockerfile = read('Dockerfile');
  assert.match(dockerfile, /DEFAULT_ENGINE=x2t/);
  assert.match(dockerfile, /ENABLED_ENGINES=x2t,libreoffice/);
});

test('Xvfb startup is bounded and execs Node after the display socket is ready', () => {
  const startup = read('docker-entrypoint.sh');
  assert.ok(startup.startsWith('#!/bin/sh\nset -eu\n'));
  assert.doesNotMatch(startup, /\r/);
  assert.match(startup, /Xvfb "\$DISPLAY".*&/);
  assert.match(startup, /until \[ -S "\/tmp\/\.X11-unix\/X\$\{display_number\}" \]/);
  assert.match(startup, /kill -0 "\$xvfb_pid"/);
  assert.match(startup, /"\$attempt" -ge 10/);
  assert.match(startup, /exec node server\.js\s*$/);
});
