const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const projectRoot = path.join(__dirname, '..');
const miniRoot = path.join(projectRoot, 'miniprogram');

function runtime(options = {}) {
  const modules = new Map();
  const pages = new Map();
  const components = new Map();
  const cloudInitializations = [];
  let app;
  let loadingFile;
  let privacyHandler;
  const wx = {
    env: { USER_DATA_PATH: '/mini-runtime-test' },
    getDeviceInfo: () => ({ platform: 'devtools' }),
    getFileSystemManager: () => ({ readdir: ({ success }) => success({ files: [] }) }),
    onNeedPrivacyAuthorization: (handler) => { privacyHandler = handler; }
  };
  if (options.cloud !== false) {
    wx.cloud = {
      init: (settings) => {
        if (options.cloudInitFails) throw new Error('Cloud initialization unavailable');
        cloudInitializations.push(settings);
      }
    };
  }
  const context = vm.createContext({
    wx, console, setTimeout, clearTimeout,
    App: (definition) => { app = definition; },
    Page: (definition) => pages.set(loadingFile, definition),
    Component: (definition) => components.set(loadingFile, definition),
    getApp: () => app
  });
  function load(name, parent = path.join(miniRoot, 'app.js')) {
    assert.ok(name.startsWith('.'), `Non-client module requested: ${name}`);
    const file = path.resolve(path.dirname(parent), `${name}.js`);
    assert.ok(file.startsWith(miniRoot + path.sep), `Module outside miniprogramRoot: ${file}`);
    if (modules.has(file)) return modules.get(file).exports;
    const module = { exports: {} };
    modules.set(file, module);
    const previous = loadingFile;
    loadingFile = file;
    try {
      const factory = vm.runInContext(
        `(function(require, module, exports) {\n${fs.readFileSync(file, 'utf8')}\n})`,
        context, { filename: file }
      );
      factory((dependency) => load(dependency, file), module, module.exports);
    } finally {
      loadingFile = previous;
    }
    return module.exports;
  }
  return {
    load, context, pages, components, cloudInitializations,
    get app() { return app; },
    get privacyHandler() { return privacyHandler; }
  };
}

test('client config loads without Node globals and uses the configured cloud environment', () => {
  const mini = runtime();
  for (const name of ['process', 'Buffer', 'global', '__dirname']) {
    assert.equal(vm.runInContext(`typeof ${name}`, mini.context), 'undefined');
  }
  const config = mini.load('./config');
  assert.ok(typeof config.ENV_ID === 'string' && config.ENV_ID.length > 0);
  mini.load('./app');
  mini.app.onLaunch();
  if (config.ENV_ID === 'your-env-id') {
    assert.equal(mini.app.globalData.cloudReady, false);
    assert.equal(mini.cloudInitializations.length, 0);
  } else {
    assert.equal(mini.app.globalData.cloudReady, true);
    assert.equal(mini.cloudInitializations.length, 1);
    assert.equal(mini.cloudInitializations[0].env, config.ENV_ID);
    assert.equal(mini.cloudInitializations[0].traceUser, true);
  }
});

test('all declared pages and custom components register in the mini program runtime', async () => {
  const mini = runtime();
  mini.load('./app');
  mini.app.onLaunch();
  const manifest = JSON.parse(fs.readFileSync(path.join(miniRoot, 'app.json'), 'utf8'));
  for (const pageName of manifest.pages) {
    mini.load(`./${pageName}`);
    const definition = mini.pages.get(path.join(miniRoot, `${pageName}.js`));
    assert.ok(definition, `Page not registered: ${pageName}`);
    const page = { ...definition, data: { ...definition.data } };
    page.setData = (changes) => Object.assign(page.data, changes);
    if (page.onLoad) page.onLoad();
    if (page.onUnload) page.onUnload();
    const settings = JSON.parse(fs.readFileSync(path.join(miniRoot, `${pageName}.json`), 'utf8'));
    for (const componentPath of Object.values(settings.usingComponents || {})) {
      const componentName = componentPath.startsWith('/')
        ? `.${componentPath}`
        : `./${path.posix.join(path.posix.dirname(pageName), componentPath)}`;
      mini.load(componentName);
    }
  }
  assert.equal(mini.pages.size, manifest.pages.length);
  const privacyPath = path.join(miniRoot, 'components/privacy-popup/privacy-popup.js');
  const definition = mini.components.get(privacyPath);
  assert.ok(definition, 'Privacy component not registered');
  const component = { ...definition.methods, data: { ...definition.data } };
  component.setData = (changes) => Object.assign(component.data, changes);
  definition.lifetimes.attached.call(component);
  let result;
  mini.privacyHandler((value) => { result = value; });
  assert.equal(component.data.visible, true);
  component.onAgree();
  assert.equal(result.event, 'agree');
  assert.equal(component.data.visible, false);
  definition.lifetimes.detached.call(component);
  assert.equal(mini.app.globalData.privacyListener, null);
  mini.app.onHide();
  await Promise.resolve();
});

test('App still launches when the cloud SDK is unavailable or initialization fails', () => {
  for (const options of [{ cloud: false }, { cloudInitFails: true }]) {
    const mini = runtime(options);
    mini.load('./app');
    assert.doesNotThrow(() => mini.app.onLaunch());
    assert.equal(mini.app.globalData.cloudReady, false);
    mini.load('./pages/index/index');
    assert.equal(mini.pages.size, 1);
  }
});

test('root project points to the front end and local settings do not override its library', () => {
  const project = JSON.parse(fs.readFileSync(path.join(projectRoot, 'project.config.json'), 'utf8'));
  const localPath = path.join(projectRoot, 'project.private.config.json');
  const local = fs.existsSync(localPath) ? JSON.parse(fs.readFileSync(localPath, 'utf8')) : {};
  assert.equal(project.miniprogramRoot, 'miniprogram/');
  assert.equal(project.cloudfunctionRoot, 'cloudfunctions/');
  assert.equal(project.compileType, 'miniprogram');
  assert.ok(!local.libVersion || local.libVersion === project.libVersion);
});
