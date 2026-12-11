// How the test runner (18.3 step 5) finds and loads modules, as Node does.
//
// A specifier is a built-in (`node:fs`, or `fs`), one of the test runners'
// interfaces (`vitest`, `@jest/globals`, `tape`, `expect`), a path, `#name`
// from the nearest package.json's `imports`, `@fwa/<name>` of the checkout, the
// package's own name (a self-reference), or a package found in node_modules
// from the importing file up to the root. A package's `exports` is followed
// with the conditions node, import or require, module-sync and default, after
// those the nearest tsconfig.json lists as customConditions; without
// it, its `main`, then its index. A path is tried as it is, then a `.js` path as
// its `.ts` source, then with each extension, then as a directory: its
// package.json `main`, then its index.
//
// An ES module or a TypeScript file is turned into a CommonJS one by the
// compiler's transpileModule, with `import.meta` and `import()` kept for the
// runner to answer. A module with top-level await is evaluated as an async
// function, after the modules it imports, and so is every module that imports
// one. Each test file gets fresh modules, as each runs in its own process in
// Node; what the compiler made of a file is kept for the next.

/** An expression: `function (sandbox)` returning `newLoader(root)`. */
export const LOADER: string = String.raw`function (sandbox) {
  var pathModule = sandbox.builtin('path');
  var COMPONENTS = ['agent', 'sandbox', 'egress', 'providers', 'hosts', 'ui', 'evals'];
  var EXTENSIONS = ['.js', '.mjs', '.cjs', '.json', '.ts', '.tsx', '.mts', '.cts', '.jsx'];
  var SOURCES = { '.js': ['.ts', '.tsx'], '.jsx': ['.tsx'], '.mjs': ['.mts'], '.cjs': ['.cts'] };
  var CONDITIONS = { import: ['node', 'import', 'module-sync', 'default'], require: ['node', 'require', 'module-sync', 'default'] };
  var hasOwn = function (object, key) { return Object.prototype.hasOwnProperty.call(object, key); };

  // --- the workspace, as the loader sees it: listings and package.json files, kept until a test writes ---

  var listings = {};
  var packages = {};
  var customConditions = {};
  sandbox.fileChanged = function () { listings = {}; packages = {}; customConditions = {}; };

  function listing(dir) {
    if (hasOwn(listings, dir)) return listings[dir];
    var answer = sandbox.call('list', [dir]);
    var entries = null;
    if (answer.kind === 'Entries') {
      entries = {};
      answer.entries.forEach(function (entry) { entries[entry[0]] = entry[1]; });
    }
    listings[dir] = entries;
    return entries;
  }
  function kindOf(path) {
    if (path === '/') return 'Directory';
    var entries = listing(pathModule.dirname(path));
    var name = pathModule.basename(path);
    return entries !== null && hasOwn(entries, name) ? entries[name] : undefined;
  }
  function readText(path) {
    var answer = sandbox.call('read', [path]);
    if (answer.kind !== 'Text') throw notFound(path, answer.why);
    return answer.text;
  }
  function packageJson(dir) {
    if (hasOwn(packages, dir)) return packages[dir];
    var file = dir === '/' ? '/package.json' : dir + '/package.json';
    var json = null;
    if (kindOf(file) === 'File') {
      try { json = JSON.parse(readText(file)); } catch (error) {
        throw sandbox.coded(Error, 'ERR_INVALID_PACKAGE_CONFIG', 'cannot import from ' + dir + ': its package.json is not valid JSON: ' + error.message);
      }
      if (json === null || typeof json !== 'object') json = {};
    }
    packages[dir] = json;
    return json;
  }
  // The package a file is in: the nearest package.json above it, not looking past a node_modules directory.
  function scopeOf(path) {
    var dir = pathModule.dirname(path);
    while (true) {
      var json = packageJson(dir);
      if (json !== null) return { dir: dir, json: json };
      if (dir === '/' || pathModule.basename(dir) === 'node_modules') return null;
      dir = pathModule.dirname(dir);
    }
  }

  function notFound(path, why) {
    return sandbox.coded(Error, 'MODULE_NOT_FOUND', 'cannot import ' + path + ': ' + why);
  }

  // --- resolution ------------------------------------------------------------------------

  function asFile(path) {
    if (kindOf(path) === 'File') return path;
    var ext = pathModule.extname(path);
    if (hasOwn(SOURCES, ext)) {
      var stem = path.slice(0, -ext.length);
      for (var s = 0; s < SOURCES[ext].length; s++) if (kindOf(stem + SOURCES[ext][s]) === 'File') return stem + SOURCES[ext][s];
    }
    for (var e = 0; e < EXTENSIONS.length; e++) if (kindOf(path + EXTENSIONS[e]) === 'File') return path + EXTENSIONS[e];
    return undefined;
  }
  function asDirectory(path) {
    if (kindOf(path) !== 'Directory') return undefined;
    var json = packageJson(path);
    if (json !== null && typeof json.main === 'string' && json.main !== '') {
      var main = pathModule.resolve(path, json.main);
      var found = asFile(main) || asIndex(main);
      if (found !== undefined) return found;
    }
    return asIndex(path);
  }
  function asIndex(dir) {
    if (kindOf(dir) !== 'Directory') return undefined;
    for (var e = 0; e < EXTENSIONS.length; e++) if (kindOf(dir + '/index' + EXTENSIONS[e]) === 'File') return dir + '/index' + EXTENSIONS[e];
    return undefined;
  }
  // Why a directory has no module to load: its main names a file that is not there (often one a build writes), or it has none.
  function noEntry(dir) {
    var json = packageJson(dir);
    if (json !== null && typeof json.main === 'string' && json.main !== '') return 'its package.json main ' + pathModule.resolve(dir, json.main) + ' is not there, and it has no index file';
    return 'it has no package.json main and no index file';
  }
  function resolvePath(path) {
    var found = asFile(path) || asDirectory(path);
    if (found !== undefined) return found;
    if (kindOf(path) === 'Directory') throw notFound(path, 'it is a directory: ' + noEntry(path));
    throw notFound(path, 'it is not there' + (pathModule.extname(path) === '' ? ' (nor with ' + EXTENSIONS.join(', ') + ', nor as a directory)' : ''));
  }

  // A target of "exports" or "imports", with "*" in it replaced: a path in the package, or for "imports" a package.
  function target(value, match, dir, conditions, imports, from) {
    if (typeof value === 'string') {
      var filled = match === null ? value : value.split('*').join(match);
      if (filled.slice(0, 2) === './') return { path: pathModule.resolve(dir, filled) };
      if (imports && filled.charAt(0) !== '.' && filled.charAt(0) !== '/') return { specifier: filled };
      throw sandbox.coded(Error, 'ERR_INVALID_PACKAGE_TARGET', 'cannot import from ' + dir + ': its package.json has the target "' + value + '", which does not start with ./');
    }
    if (Array.isArray(value)) {
      for (var i = 0; i < value.length; i++) {
        try {
          var tried = target(value[i], match, dir, conditions, imports, from);
          if (tried !== undefined && tried !== null) return tried;
        } catch (error) {
          if (i === value.length - 1) throw error;
        }
      }
      return undefined;
    }
    if (value !== null && typeof value === 'object') {
      var keys = Object.keys(value);
      for (var k = 0; k < keys.length; k++) {
        if (keys[k] === 'default' || conditions.indexOf(keys[k]) >= 0) {
          var chosen = target(value[keys[k]], match, dir, conditions, imports, from);
          if (chosen !== undefined) return chosen;
        }
      }
      return undefined;
    }
    return null;
  }
  // Node's PACKAGE_EXPORTS_RESOLVE and PACKAGE_IMPORTS_RESOLVE: an exact key, else the longest pattern with one *.
  function mapped(map, key, dir, conditions, imports, from) {
    if (hasOwn(map, key) && key.indexOf('*') < 0) return target(map[key], null, dir, conditions, imports, from);
    var best = null;
    Object.keys(map).forEach(function (pattern) {
      var star = pattern.indexOf('*');
      if (star < 0 || pattern.indexOf('*', star + 1) >= 0) return;
      var head = pattern.slice(0, star);
      var tail = pattern.slice(star + 1);
      if (key.length >= pattern.length && key.slice(0, head.length) === head && key.slice(key.length - tail.length) === tail) {
        if (best === null || head.length > best.head.length || (head.length === best.head.length && pattern.length > best.pattern.length)) best = { pattern: pattern, head: head, match: key.slice(head.length, key.length - tail.length) };
      }
    });
    if (best === null) return undefined;
    return target(map[best.pattern], best.match, dir, conditions, imports, from);
  }
  function viaExports(dir, exports, subpath, conditions, specifier, from) {
    var map = exports;
    if (typeof exports === 'string' || Array.isArray(exports) || (exports !== null && typeof exports === 'object' && Object.keys(exports).every(function (key) { return key.charAt(0) !== '.'; }))) map = { '.': exports };
    var found = map === null || typeof map !== 'object' ? undefined : mapped(map, subpath, dir, conditions, false, from);
    if (found === undefined || found === null) {
      throw sandbox.coded(Error, 'ERR_PACKAGE_PATH_NOT_EXPORTED', 'cannot import "' + specifier + '" from ' + from + ': the package at ' + dir + ' does not export ' + (subpath === '.' ? 'its main entry' : '"' + subpath + '"') + ' for the conditions ' + conditions.join(', '));
    }
    return resolvePath(found.path);
  }
  function inPackage(dir, subpath, conditions, specifier, from) {
    var json = packageJson(dir) || {};
    if (json.exports !== undefined && json.exports !== null) return viaExports(dir, json.exports, subpath, conditions, specifier, from);
    if (subpath !== '.') return resolvePath(pathModule.resolve(dir, subpath));
    var found = asDirectory(dir);
    if (found === undefined) throw notFound(dir, 'the package: ' + noEntry(dir));
    return found;
  }
  function splitBare(specifier) {
    var parts = specifier.split('/');
    var count = specifier.charAt(0) === '@' ? 2 : 1;
    if (parts.length < count || parts[0] === '' || (count === 2 && parts[1] === '')) return null;
    return { name: parts.slice(0, count).join('/'), subpath: parts.length > count ? './' + parts.slice(count).join('/') : '.' };
  }

  // The conditions of the nearest tsconfig.json's customConditions (following a relative
  // extends), which a repository sets to have its own packages resolve to their source, as
  // its test runner's configuration does.
  function tsconfigConditions(file, depth) {
    var parsed = ts.parseConfigFileTextToJson(file, readText(file));
    if (parsed.error !== undefined) throw sandbox.coded(Error, 'ERR_INVALID_TSCONFIG', 'cannot read ' + file + ': ' + ts.flattenDiagnosticMessageText(parsed.error.messageText, ' '));
    var config = parsed.config || {};
    var options = config.compilerOptions || {};
    if (Array.isArray(options.customConditions)) return options.customConditions.filter(function (name) { return typeof name === 'string'; });
    var base = config['extends'];
    if (typeof base === 'string' && (base.charAt(0) === '.' || base.charAt(0) === '/') && depth < 8) {
      var next = pathModule.resolve(pathModule.dirname(file), base);
      if (pathModule.extname(next) !== '.json') next += '.json';
      if (kindOf(next) === 'File') return tsconfigConditions(next, depth + 1);
    }
    return [];
  }
  function conditionsFor(from) {
    var dir = pathModule.dirname(from);
    if (hasOwn(customConditions, dir)) return customConditions[dir];
    var found = [];
    for (var at = dir; ; at = pathModule.dirname(at)) {
      if (pathModule.basename(at) === 'node_modules') break;
      var file = at === '/' ? '/tsconfig.json' : at + '/tsconfig.json';
      if (kindOf(file) === 'File') { found = tsconfigConditions(file, 0); break; }
      if (at === '/') break;
    }
    customConditions[dir] = found;
    return found;
  }

  // What a specifier names, from the file from, imported (mode 'import') or required: a built-in, an interface, or a file.
  function resolve(specifier, from, mode, root) {
    if (typeof specifier !== 'string' || specifier === '') throw sandbox.typeError('ERR_INVALID_ARG_VALUE', 'The argument "id" must be a non-empty string. Received ' + sandbox.describeType(specifier));
    var builtin = sandbox.builtinName(specifier);
    if (builtin !== undefined) return { kind: 'builtin', name: builtin };
    if (specifier.indexOf('node:') === 0) throw sandbox.coded(Error, 'ERR_UNKNOWN_BUILTIN_MODULE', 'cannot import "' + specifier + '": Node has no such built-in module');
    if (sandbox.interfaceNames().indexOf(specifier) >= 0) return { kind: 'interface', name: specifier };
    var conditions = conditionsFor(from).concat(CONDITIONS[mode]);
    if (specifier.indexOf('file:') === 0) return { kind: 'file', path: resolvePath(sandbox.builtin('url').fileURLToPath(specifier)) };
    if (specifier.charAt(0) === '/') return { kind: 'file', path: resolvePath(pathModule.normalize(specifier)) };
    if (specifier === '.' || specifier === '..' || specifier.slice(0, 2) === './' || specifier.slice(0, 3) === '../') {
      return { kind: 'file', path: resolvePath(pathModule.resolve(pathModule.dirname(from), specifier)) };
    }
    if (specifier.charAt(0) === '#') {
      var scope = scopeOf(from);
      var found = scope !== null && scope.json.imports !== null && typeof scope.json.imports === 'object' ? mapped(scope.json.imports, specifier, scope.dir, conditions, true, from) : undefined;
      if (found === undefined || found === null) throw sandbox.coded(Error, 'ERR_PACKAGE_IMPORT_NOT_DEFINED', 'cannot import "' + specifier + '" from ' + from + ': ' + (scope === null ? 'it is in no package' : 'the package.json at ' + scope.dir + ' does not define it in "imports"'));
      if (found.path !== undefined) return { kind: 'file', path: resolvePath(found.path) };
      return resolve(found.specifier, scope.dir + '/package.json', mode, root);
    }
    var bare = splitBare(specifier);
    if (bare === null) throw sandbox.typeError('ERR_INVALID_MODULE_SPECIFIER', 'cannot import "' + specifier + '": it is not a valid package name');
    var named = /^@fwa\/([a-z0-9-]+)$/.exec(specifier);
    if (named !== null) {
      for (var c = 0; c < COMPONENTS.length; c++) {
        var entry = pathModule.resolve(root, 'packages', COMPONENTS[c], named[1], 'src/index.ts');
        if (kindOf(entry) === 'File') return { kind: 'file', path: entry };
      }
    }
    // A package names itself through its "exports", as in Node.
    var own = scopeOf(from);
    if (own !== null && own.json.name === bare.name && own.json.exports !== undefined && own.json.exports !== null) {
      return { kind: 'file', path: inPackage(own.dir, bare.subpath, conditions, specifier, from) };
    }
    var dir = pathModule.dirname(from);
    while (true) {
      if (pathModule.basename(dir) !== 'node_modules') {
        var candidate = pathModule.join(dir, 'node_modules', bare.name);
        if (kindOf(candidate) === 'Directory') return { kind: 'file', path: inPackage(candidate, bare.subpath, conditions, specifier, from) };
      }
      if (dir === '/') break;
      dir = pathModule.dirname(dir);
    }
    // Without "exports", a package's own name reaches its main entry only where a tool links it into node_modules; the reach study's projects test themselves this way.
    if (own !== null && own.json.name === bare.name) return { kind: 'file', path: inPackage(own.dir, bare.subpath, conditions, specifier, from) };
    throw sandbox.coded(Error, 'MODULE_NOT_FOUND', 'cannot import "' + specifier + '" from ' + from + ': there is no node_modules/' + bare.name + ' in ' + pathModule.dirname(from) + ' or any directory above it');
  }

  // --- turning a file into a module --------------------------------------------------------

  var compiled = {};
  var ESM_SYNTAX = /(^|[^.\w$])(import\s*[({*'"]|import\s+[\w$]|export\s*[{*]|export\s+[\w$]|import\.meta)/;

  function transformers(state) {
    var before = function (context) {
      var f = ts.factory;
      function visit(node, top) {
        if (ts.isMetaProperty(node) && node.keywordToken === ts.SyntaxKind.ImportKeyword) return f.createIdentifier('__fwaImportMeta');
        if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
          var args = ts.visitNodes(node.arguments, function (child) { return visit(child, top); });
          return f.createCallExpression(f.createIdentifier('__fwaDynamicImport'), undefined, [args[0]]);
        }
        if (top && (ts.isAwaitExpression(node) || (ts.isForOfStatement(node) && node.awaitModifier !== undefined))) state.tla = true;
        var inner = top && !ts.isFunctionLike(node) && !ts.isClassLike(node);
        return ts.visitEachChild(node, function (child) { return visit(child, inner); }, context);
      }
      return function (file) { return visit(file, true); };
    };
    // The compiler's own require() calls, the module's imports, are the ones it made: they have no position in the source.
    var after = function (context) {
      var f = ts.factory;
      function visit(node) {
        if (ts.isCallExpression(node) && node.pos === -1 && ts.isIdentifier(node.expression) && ts.idText(node.expression) === 'require' && node.arguments.length === 1 && ts.isStringLiteral(node.arguments[0])) {
          state.imports.push(node.arguments[0].text);
          return f.updateCallExpression(node, f.createIdentifier('__fwaImport'), undefined, node.arguments);
        }
        return ts.visitEachChild(node, visit, context);
      }
      return function (file) { return visit(file); };
    };
    return { before: [before], after: [after] };
  }

  function isModuleScope(path) {
    var scope = scopeOf(path);
    return scope !== null && scope.json.type === 'module';
  }

  // What the compiler made of a file: { kind, code, imports, tla }. Kept while the file's text is the same.
  function compile(path) {
    var text = readText(path);
    if (hasOwn(compiled, path) && compiled[path].text === text) return compiled[path];
    var ext = pathModule.extname(path);
    var result;
    if (ext === '.json') {
      result = { kind: 'json', text: text };
    } else if (ext === '.node') {
      throw sandbox.notInSandbox('the native addon ' + path, 'the sandbox has no native code');
    } else {
      var body = text.charAt(0) === '#' && text.charAt(1) === '!' ? '//' + text.slice(2) : text;
      var typescript = /^\.[mc]?tsx?$/.test(ext);
      var esm = typescript || ext === '.mjs' || ESM_SYNTAX.test(body) || (ext === '.js' && isModuleScope(path) && /\bawait\b/.test(body));
      if (!esm || ext === '.cjs' && !ESM_SYNTAX.test(body)) {
        result = { kind: 'cjs', code: body, imports: [], tla: false };
      } else {
        var state = { tla: false, imports: [] };
        var output = ts.transpileModule(body, {
          // An .mjs or .mts file would stay an ES module, its import statements left for an engine that cannot link them here.
          fileName: path.replace(/\.m([jt]s)$/, '.$1').replace(/\.c([jt]s)$/, '.$1'),
          reportDiagnostics: false,
          compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, verbatimModuleSyntax: false, esModuleInterop: true, sourceMap: false, inlineSourceMap: false, jsx: ts.JsxEmit.React },
          transformers: transformers(state),
        }).outputText;
        result = { kind: 'esm', code: output, imports: state.imports, tla: state.tla };
      }
    }
    result.text = text;
    compiled[path] = result;
    return result;
  }

  // --- a set of modules, fresh for each test file ------------------------------------------

  function newLoader(root) {
    var records = {};
    var requireCache = {};
    var main = null;

    function namespaceOf(exports, kind) {
      if (kind === 'esm' && exports !== null && typeof exports === 'object' && exports.__esModule) return exports;
      var ns = {};
      if (exports !== null && (typeof exports === 'object' || typeof exports === 'function')) {
        Object.keys(exports).forEach(function (key) { if (key !== 'default') ns[key] = exports[key]; });
      }
      ns['default'] = exports;
      return ns;
    }

    // Links a file and everything it imports, as an ES module graph is linked before any of it runs.
    function link(path) {
      if (hasOwn(records, path)) return records[path];
      var made = compile(path);
      var module = { id: path, filename: path, path: pathModule.dirname(path), exports: {}, loaded: false, children: [], paths: [], parent: null };
      var record = { path: path, kind: made.kind, made: made, module: module, state: 'new', deps: {}, order: [], async: undefined, promise: null };
      records[path] = record;
      module.require = requireFrom(record);
      requireCache[path] = module;
      try {
        made.kind === 'esm' && made.imports.forEach(function (specifier) {
          if (hasOwn(record.deps, specifier)) return;
          var found = resolve(specifier, path, 'import', root);
          record.deps[specifier] = found;
          if (found.kind === 'file') { found.record = link(found.path); record.order.push(found.record); }
        });
      } catch (error) {
        delete records[path];
        delete requireCache[path];
        throw error;
      }
      return record;
    }
    function isAsync(record, visiting) {
      if (record.async !== undefined) return record.async;
      if (visiting.indexOf(record) >= 0) return false;
      var async = record.made.tla === true;
      for (var i = 0; !async && i < record.order.length; i++) async = isAsync(record.order[i], visiting.concat([record]));
      if (visiting.length === 0 || async) record.async = async;
      return async;
    }

    function valueOf(found) {
      if (found.kind === 'builtin') return sandbox.builtin(found.name);
      if (found.kind === 'interface') return sandbox.interfaceModule(found.name);
      return evaluate(link(found.path));
    }

    function requireFrom(record) {
      var require = function (specifier) {
        var found = resolve(specifier, record.path, 'require', root);
        if (found.kind !== 'file') return valueOf(found);
        var child = link(found.path);
        if (isAsync(child, [])) throw sandbox.coded(Error, 'ERR_REQUIRE_ASYNC_MODULE', 'cannot require ' + found.path + ' from ' + record.path + ': it, or a module it imports, has top-level await; import it instead');
        return evaluate(child);
      };
      require.resolve = function (specifier) {
        var found = resolve(specifier, record.path, 'require', root);
        return found.kind === 'file' ? found.path : found.kind === 'builtin' ? 'node:' + found.name : found.name;
      };
      require.resolve.paths = function () { return []; };
      require.cache = requireCache;
      Object.defineProperty(require, 'main', { get: function () { return main === null ? undefined : main.module; } });
      require.extensions = {};
      return require;
    }

    function meta(record) {
      var url = sandbox.builtin('url').pathToFileURL(record.path).href;
      return {
        url: url,
        filename: record.path,
        dirname: pathModule.dirname(record.path),
        main: main === record,
        resolve: function (specifier) {
          var found = resolve(specifier, record.path, 'import', root);
          return found.kind === 'file' ? sandbox.builtin('url').pathToFileURL(found.path).href : found.kind === 'builtin' ? 'node:' + found.name : found.name;
        },
      };
    }

    function dynamicImport(record) {
      return function (specifier) {
        return new Promise(function (resolveImport) {
          var found = resolve(String(specifier), record.path, 'import', root);
          if (found.kind !== 'file') { resolveImport(namespaceOf(valueOf(found), 'cjs')); return; }
          var child = link(found.path);
          if (!isAsync(child, [])) { resolveImport(namespaceOf(evaluate(child), child.kind)); return; }
          resolveImport(evaluateAsync(child).then(function () { return namespaceOf(child.module.exports, child.kind); }));
        });
      };
    }

    function body(record, async) {
      var made = record.made;
      if (made.kind === 'json') {
        try { record.module.exports = JSON.parse(made.text); } catch (error) { throw new SyntaxError(record.path + ': ' + error.message); }
        return undefined;
      }
      var run = new Function('exports', 'require', 'module', '__filename', '__dirname', '__fwaImport', '__fwaImportMeta', '__fwaDynamicImport',
        'return (' + (async && made.tla ? 'async ' : '') + 'function () {\n' + made.code + '\n}).call(this);\n//# sourceURL=' + record.path);
      var module = record.module;
      var imported = function (specifier) {
        var found = hasOwn(record.deps, specifier) ? record.deps[specifier] : resolve(specifier, record.path, 'import', root);
        if (found.kind !== 'file') return valueOf(found);
        var child = found.record || link(found.path);
        if (child.state !== 'done' && child.state !== 'evaluating' && isAsync(child, [])) throw new Error('the module ' + child.path + ' was imported before its top-level await finished');
        return evaluate(child);
      };
      return run.call(module.exports, module.exports, module.require, module, record.path, pathModule.dirname(record.path), imported, made.kind === 'esm' ? meta(record) : undefined, dynamicImport(record));
    }

    // Runs a module that has no top-level await anywhere below it. One that is running already gives what it has so far, as in Node.
    function evaluate(record) {
      if (record.state === 'done' || record.state === 'evaluating') return record.module.exports;
      record.state = 'evaluating';
      try {
        body(record, false);
      } catch (error) {
        // As in Node: a module that threw is forgotten, so the next import of it throws again instead of getting what it made before.
        forget(record);
        throw error;
      }
      record.state = 'done';
      record.module.loaded = true;
      return record.module.exports;
    }
    function forget(record) {
      record.state = 'new';
      delete records[record.path];
      delete requireCache[record.path];
    }

    function evaluateAsync(record) {
      if (!isAsync(record, [])) return Promise.resolve().then(function () { return evaluate(record); });
      if (record.promise !== null) return record.promise;
      record.state = 'evaluating';
      record.promise = (async function () {
        for (var i = 0; i < record.order.length; i++) {
          var child = record.order[i];
          if (child.state === 'done' || child.state === 'evaluating') continue;
          if (isAsync(child, [])) await evaluateAsync(child);
          else evaluate(child);
        }
        try {
          await body(record, true);
        } catch (error) {
          forget(record);
          throw error;
        }
        record.state = 'done';
        record.module.loaded = true;
        return record.module.exports;
      })();
      return record.promise;
    }

    return {
      // Loads a test file: undefined once it has run, or a promise when it has top-level await below it.
      entry: function (path) {
        var record = link(path);
        main = record;
        if (isAsync(record, [])) return evaluateAsync(record);
        evaluate(record);
        return undefined;
      },
      requireFrom: function (path) {
        var record = { path: path, kind: 'cjs', made: { kind: 'cjs' }, module: null, deps: {}, order: [] };
        return requireFrom(record);
      },
      resolve: function (specifier, from) { return resolve(specifier, from, 'require', root); },
      // The package.json a file belongs to, or null.
      scopeOf: scopeOf,
    };
  }

  return newLoader;
}`;
