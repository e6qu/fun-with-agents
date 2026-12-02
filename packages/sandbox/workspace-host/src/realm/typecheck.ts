// The type checker (30.3): a fixed program that runs in the sandbox's
// JavaScript engine after the TypeScript compiler has been loaded there. It
// builds the compiler's program over the named files, or over the project a
// tsconfig file describes, and returns its diagnostics. Every file is read
// through a synchronous host call: workspace files with the caller's path
// rules, the compiler's library files (lib.es2023.d.ts and the rest) from the
// host, which has them beside the compiler. It writes nothing.
//
// The guest answers with one of:
//   { kind: 'Checked', files, total, errors, diagnostics: [{ file, line, column, code, category, message }] }
//   { kind: 'TooManyFiles', limit }
//   { kind: 'ProjectUnreadable', detail }
// The agent side parses that answer like any other output of the sandbox.

/**
 * Where the compiler's library files appear to the compiler. Not a workspace
 * path the checker reads: a name under it is answered by the host's library.
 */
export const TYPESCRIPT_LIBRARY_DIRECTORY = '/__fwa_typescript_lib__';

/** A library file name the host may be asked for: `lib.<name>.d.ts`, nothing with a directory in it. */
export const TYPESCRIPT_LIBRARY_FILE = /^lib(?:\.[a-z0-9]+(?:[-.][a-z0-9]+)*)?\.d\.ts$/;

/**
 * Evaluates to nothing and leaves `__fwaTypecheck(target, cwd, maxFiles,
 * maxDiagnostics)` behind: a function that returns the answer.
 */
export const TYPECHECK_PROGRAM: string = String.raw`
var __fwaTypecheck = (function () {
  'use strict';
  var LIBRARY = '${TYPESCRIPT_LIBRARY_DIRECTORY}/';

  // Named files are checked with these settings: strict, current ECMAScript, the
  // imports of a bundler (with .ts extensions), and no ambient types from node_modules.
  function fileDefaults() {
    return {
      strict: true,
      noEmit: true,
      skipLibCheck: true,
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      allowImportingTsExtensions: true,
      lib: ['lib.es2023.d.ts'],
      types: [],
    };
  }

  function call(name, argument) {
    return JSON.parse(__hostCallSync(name, JSON.stringify([argument])));
  }

  function dirname(path) {
    var cut = path.lastIndexOf('/');
    return cut <= 0 ? '/' : path.slice(0, cut);
  }

  function TooManyFiles() {}

  return function (target, cwd, maxFiles, maxDiagnostics) {
    var texts = new Map();
    var listings = new Map();
    var sources = 0;

    function inLibrary(path) {
      return path.indexOf(LIBRARY) === 0;
    }
    function text(path) {
      if (texts.has(path)) return texts.get(path);
      var answer = inLibrary(path) ? call('library', path.slice(LIBRARY.length)) : call('read', path);
      var found = answer.kind === 'Text' ? answer.text : undefined;
      texts.set(path, found);
      return found;
    }
    function listing(path) {
      if (inLibrary(path)) return undefined;
      if (listings.has(path)) return listings.get(path);
      var answer = call('entries', path);
      var found = answer.kind === 'Directory' ? { files: answer.files, directories: answer.directories } : undefined;
      listings.set(path, found);
      return found;
    }

    var host = {
      getSourceFile: function (name, languageVersion) {
        var source = text(name);
        if (source === undefined) return undefined;
        if (!inLibrary(name)) {
          sources += 1;
          if (sources > maxFiles) throw new TooManyFiles();
        }
        return ts.createSourceFile(name, source, languageVersion);
      },
      getDefaultLibFileName: function (options) {
        return LIBRARY + ts.getDefaultLibFileName(options);
      },
      getDefaultLibLocation: function () {
        return LIBRARY.slice(0, -1);
      },
      writeFile: function () {},
      getCurrentDirectory: function () {
        return cwd;
      },
      getDirectories: function (path) {
        var found = listing(path);
        return found === undefined ? [] : found.directories;
      },
      fileExists: function (path) {
        return text(path) !== undefined;
      },
      directoryExists: function (path) {
        return inLibrary(path + '/') || listing(path) !== undefined;
      },
      readFile: function (path) {
        return text(path);
      },
      realpath: function (path) {
        return path;
      },
      getCanonicalFileName: function (path) {
        return path;
      },
      useCaseSensitiveFileNames: function () {
        return true;
      },
      getNewLine: function () {
        return '\n';
      },
    };

    function described(diagnostic) {
      var file = '';
      var line = 0;
      var column = 0;
      if (diagnostic.file !== undefined && diagnostic.start !== undefined) {
        var place = diagnostic.file.getLineAndCharacterOfPosition(diagnostic.start);
        file = diagnostic.file.fileName;
        line = place.line + 1;
        column = place.character + 1;
      }
      return {
        file: file,
        line: line,
        column: column,
        code: diagnostic.code,
        category: ts.DiagnosticCategory[diagnostic.category],
        message: ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'),
      };
    }

    try {
      var options;
      var roots;
      var problems = [];
      if (target.kind === 'Project') {
        var read = ts.readConfigFile(target.tsconfig, function (path) {
          return text(path);
        });
        if (read.error !== undefined) return { kind: 'ProjectUnreadable', detail: ts.flattenDiagnosticMessageText(read.error.messageText, '\n') };
        var parseHost = {
          useCaseSensitiveFileNames: true,
          fileExists: host.fileExists,
          readFile: host.readFile,
          readDirectory: function (root, extensions, excludes, includes, depth) {
            return ts.matchFiles(root, extensions, excludes, includes, true, cwd, depth, function (path) {
              var found = listing(path);
              return found === undefined ? { files: [], directories: [] } : found;
            }, function (path) {
              return path;
            });
          },
        };
        var parsed = ts.parseJsonConfigFileContent(read.config, parseHost, dirname(target.tsconfig), undefined, target.tsconfig);
        options = parsed.options;
        // A check writes nothing, whatever the project says it emits.
        options.noEmit = true;
        roots = parsed.fileNames;
        problems = parsed.errors;
      } else {
        options = fileDefaults();
        roots = target.files;
      }
      var program = ts.createProgram(roots, options, host);
      var all = problems.concat(ts.getPreEmitDiagnostics(program));
      var shown = [];
      var errors = 0;
      for (var i = 0; i < all.length; i++) {
        if (all[i].category === ts.DiagnosticCategory.Error) errors += 1;
        if (shown.length < maxDiagnostics) shown.push(described(all[i]));
      }
      return { kind: 'Checked', files: sources, total: all.length, errors: errors, diagnostics: shown };
    } catch (cause) {
      if (cause instanceof TooManyFiles) return { kind: 'TooManyFiles', limit: maxFiles };
      throw cause;
    }
  };
})();
`;
