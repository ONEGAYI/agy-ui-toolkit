// 这两个函数也会被序列化到 renderer，不能引用 Node 或模块作用域。
function isLocalTopPage() {
  return window === window.top && ['http:', 'https:'].includes(window.location.protocol)
    && ['127.0.0.1', 'localhost', '[::1]'].includes(window.location.hostname);
}

function hasAgyHost() {
  return Boolean(document.querySelector('#root .agy-shell') || document.querySelector('[data-testid="conversation-view"]'));
}

export const hostProbe = '(' + isLocalTopPage + ')() && (' + hasAgyHost + ')()';

export function pageValue(value) {
  // JSON.parse 保留字面量中的 __proto__ 键，不让数据变成对象原型或代码。
  return 'JSON.parse(' + JSON.stringify(JSON.stringify(value)) + ')';
}

function install(factories, inputs) {
  window.__agyUiToolkit?.dispose?.();
  const modules = new Map(Object.entries(factories).map(([id, factory]) => [id, factory(inputs[id])]));
  const controller = {
    dispatch({ module, command, payload }) { return modules.get(module)?.dispatch(command, payload); },
    dispose(republish = true) {
      for (const instance of modules.values()) instance.dispose(republish);
      modules.clear();
      if (window.__agyUiToolkit === controller) delete window.__agyUiToolkit;
    },
  };
  window.__agyUiToolkit = controller;
  return true;
}

export function buildPageBootstrap(factories, data) {
  const modules = Object.entries(factories).map(([id, source]) => JSON.stringify(id) + ':' + source).join(',');
  return '(' + hostProbe + ' && (' + install + ')({' + modules + '},' + pageValue(data) + '))';
}

const dispose = (republish) => '(() => { window.__agyUiToolkit?.dispose?.(' + republish + '); return true; })()';
export const disposePage = dispose(true);
export const disposePageForSync = dispose(false);
