// The TypeScript and JavaScript indexer (22.7, D35): a fixed program that runs
// in the sandbox's JavaScript engine after the TypeScript compiler has been
// loaded there. It parses one file at a time with the compiler's own parser
// and says what the file defines, imports, calls and mentions.
//
// It reads nothing but the text it is given, so what it says depends on that
// text and the file's path alone (D34). Imports are therefore kept as written;
// no other file is looked at to resolve them.
//
// What it says is parsed on the agent side with `indexerOutputCodec`.

import { TYPESCRIPT_INDEXER_REVISION } from '../pure/indexing.ts';

/**
 * Evaluates to the indexer's version and leaves `__fwaIndex(path, text)`
 * behind, which returns the output for one file.
 */
export const TYPESCRIPT_INDEXER_PROGRAM: string =
  `var __fwaRevision = ${JSON.stringify(TYPESCRIPT_INDEXER_REVISION)};\n` +
  String.raw`
(function () {
  'use strict';

  // A name the agent side accepts as a symbol. A qualified name is two of these and a dot.
  function usable(name) {
    return typeof name === 'string' && name.length >= 1 && name.length <= 250 && !/[\u0000-\u001f\u007f]/.test(name);
  }

  function importTarget(specifier) {
    if (specifier === '.' || specifier === '..' || specifier.startsWith('./') || specifier.startsWith('../')) {
      return { kind: 'Relative', path: specifier };
    }
    return { kind: 'Module', name: specifier };
  }

  // The module an import or re-export inside a block names: a namespace or an ambient module declaration may hold one.
  function nestedSpecifier(node) {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier !== undefined && ts.isStringLiteral(node.moduleSpecifier)) return node.moduleSpecifier.text;
    if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference) && ts.isStringLiteral(node.moduleReference.expression)) return node.moduleReference.expression.text;
    return undefined;
  }

  function memberName(member) {
    if (ts.isConstructorDeclaration(member)) return 'constructor';
    var name = member.name;
    if (name === undefined) return undefined;
    if (ts.isIdentifier(name) || ts.isPrivateIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name) || ts.isNoSubstitutionTemplateLiteral(name)) {
      return name.text;
    }
    return undefined; // a computed name is not known without running the program
  }

  function boundNames(name, out) {
    if (ts.isIdentifier(name)) {
      out.push(name.text);
      return;
    }
    name.elements.forEach(function (element) {
      if (ts.isBindingElement(element)) boundNames(element.name, out);
    });
  }

  // Whether an identifier stands for a value or a type, rather than naming a declaration, a property or a label.
  function isReference(node) {
    var parent = node.parent;
    if (parent === undefined) return false;
    if (parent.name === node) return ts.isShorthandPropertyAssignment(parent);
    if (parent.propertyName === node) return false;
    if (parent.label === node) return false;
    if (ts.isQualifiedName(parent) && parent.right === node) return false;
    if (ts.isTypePredicateNode(parent) && parent.parameterName === node) return false;
    if (ts.isJsxClosingElement(parent)) return false;
    return true;
  }

  // Every name declared anywhere inside a definition. Such a name is taken to be the local one wherever
  // it appears in the definition: a fact that might be about a local is not stated.
  function collectLocals(root, locals) {
    function visit(node) {
      if (node !== root) {
        if (ts.isParameter(node) || ts.isVariableDeclaration(node) || ts.isBindingElement(node)) {
          var names = [];
          boundNames(node.name, names);
          names.forEach(function (name) { locals.add(name); });
        } else if ((ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isClassDeclaration(node) || ts.isClassExpression(node) || ts.isTypeParameterDeclaration(node)) && node.name !== undefined) {
          locals.add(node.name.text);
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(root);
  }

  globalThis.__fwaIndex = function (path, text) {
    var source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
    var problems = source.parseDiagnostics;
    if (problems.length > 0) {
      var first = problems[0];
      var at = source.getLineAndCharacterOfPosition(first.start);
      return { kind: 'Unparsable', detail: 'line ' + (at.line + 1) + ': ' + ts.flattenDiagnosticMessageText(first.messageText, ' ') };
    }

    var items = [];
    var defined = new Set();
    var bindings = new Map(); // the local name of an import, to what it imports from
    var definitions = []; // { name, nodes, klass }: the parts of the tree that belong to one symbol
    var loose = []; // top-level code that belongs to no symbol

    function define(name) {
      if (!usable(name)) return false;
      if (!defined.has(name)) {
        defined.add(name);
        items.push({ kind: 'Defines', symbol: name });
      }
      return true;
    }

    function imports(specifier) {
      var to = importTarget(specifier);
      items.push({ kind: 'Imports', target: to });
      return to;
    }

    source.statements.forEach(function (statement) {
      if (ts.isImportDeclaration(statement)) {
        if (!ts.isStringLiteral(statement.moduleSpecifier)) return;
        var from = imports(statement.moduleSpecifier.text);
        var clause = statement.importClause;
        if (clause === undefined) return;
        if (clause.name !== undefined) bindings.set(clause.name.text, from);
        var named = clause.namedBindings;
        if (named === undefined) return;
        if (ts.isNamespaceImport(named)) bindings.set(named.name.text, from);
        else named.elements.forEach(function (element) { bindings.set(element.name.text, from); });
      } else if (ts.isImportEqualsDeclaration(statement)) {
        var reference = statement.moduleReference;
        if (ts.isExternalModuleReference(reference) && ts.isStringLiteral(reference.expression)) {
          bindings.set(statement.name.text, imports(reference.expression.text));
        }
      } else if (ts.isExportDeclaration(statement)) {
        if (statement.moduleSpecifier !== undefined && ts.isStringLiteral(statement.moduleSpecifier)) imports(statement.moduleSpecifier.text);
      } else if (ts.isFunctionDeclaration(statement)) {
        if (statement.name !== undefined && define(statement.name.text)) definitions.push({ name: statement.name.text, nodes: [statement], klass: undefined });
        else loose.push(statement);
      } else if (ts.isClassDeclaration(statement)) {
        if (statement.name === undefined || !define(statement.name.text)) {
          loose.push(statement);
          return;
        }
        var klass = statement.name.text;
        // What is written on the class itself belongs to the class; each named member is its own symbol.
        var own = [];
        (statement.modifiers || []).forEach(function (modifier) { own.push(modifier); });
        (statement.heritageClauses || []).forEach(function (clause) { own.push(clause); });
        definitions.push({ name: klass, nodes: own, klass: undefined });
        statement.members.forEach(function (member) {
          var short = memberName(member);
          var full = klass + '.' + short;
          if (short === undefined || !usable(short) || !define(full)) {
            own.push(member);
            return;
          }
          items.push({ kind: 'Member', symbol: full, of: klass });
          definitions.push({ name: full, nodes: [member], klass: klass });
        });
      } else if (ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement) || ts.isEnumDeclaration(statement)) {
        if (define(statement.name.text)) definitions.push({ name: statement.name.text, nodes: [statement], klass: undefined });
        else loose.push(statement);
      } else if (ts.isModuleDeclaration(statement)) {
        // declare module 'name' { ... } has no symbol name; what it imports is still recorded.
        if (ts.isIdentifier(statement.name) && define(statement.name.text)) definitions.push({ name: statement.name.text, nodes: [statement], klass: undefined });
        else loose.push(statement);
      } else if (ts.isVariableStatement(statement)) {
        statement.declarationList.declarations.forEach(function (declaration) {
          if (ts.isIdentifier(declaration.name) && define(declaration.name.text)) {
            definitions.push({ name: declaration.name.text, nodes: [declaration], klass: undefined });
            return;
          }
          var names = [];
          boundNames(declaration.name, names);
          names.forEach(define);
          loose.push(declaration);
        });
      } else {
        loose.push(statement);
      }
    });

    // from === undefined: code that belongs to no symbol. Only what it imports is recorded.
    function scan(root, from, klass, locals) {
      function note(name, isCall) {
        if (from === undefined || locals.has(name)) return;
        if (defined.has(name)) {
          if (isCall) items.push({ kind: 'Calls', from: from, to: name });
          else if (name !== from) items.push({ kind: 'References', from: from, to: name });
          return;
        }
        var imported = bindings.get(name);
        if (imported !== undefined) items.push({ kind: 'Uses', from: from, target: imported });
      }

      // True when the callee was understood as a whole and need not be looked into.
      function callee(expression) {
        if (ts.isIdentifier(expression)) {
          note(expression.text, true);
          return true;
        }
        if (!ts.isPropertyAccessExpression(expression)) return false;
        var object = expression.expression;
        if (object.kind === ts.SyntaxKind.ThisKeyword && klass !== undefined) {
          var mine = klass + '.' + expression.name.text;
          if (from !== undefined && defined.has(mine)) items.push({ kind: 'Calls', from: from, to: mine });
          return true;
        }
        if (ts.isIdentifier(object) && !locals.has(object.text)) {
          var qualified = object.text + '.' + expression.name.text;
          if (from !== undefined && defined.has(qualified)) {
            items.push({ kind: 'Calls', from: from, to: qualified });
            return true;
          }
        }
        return false;
      }

      function visit(node) {
        var nested = nestedSpecifier(node);
        if (nested !== undefined) {
          var target = imports(nested);
          if (from !== undefined) items.push({ kind: 'Uses', from: from, target: target });
          return;
        }
        if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
          var args = node.arguments || [];
          var loads =
            ts.isCallExpression(node) &&
            args.length === 1 &&
            ts.isStringLiteralLike(args[0]) &&
            (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
              (ts.isIdentifier(node.expression) && node.expression.text === 'require' && !locals.has('require') && !defined.has('require') && !bindings.has('require')));
          if (loads) {
            var to = imports(args[0].text);
            if (from !== undefined) items.push({ kind: 'Uses', from: from, target: to });
            return;
          }
          if (!callee(node.expression)) visit(node.expression);
          (node.typeArguments || []).forEach(visit);
          args.forEach(visit);
          return;
        }
        if (ts.isIdentifier(node)) {
          if (isReference(node)) note(node.text, false);
          return;
        }
        ts.forEachChild(node, visit);
      }
      visit(root);
    }

    definitions.forEach(function (definition) {
      var locals = new Set();
      definition.nodes.forEach(function (node) { collectLocals(node, locals); });
      definition.nodes.forEach(function (node) { scan(node, definition.name, definition.klass, locals); });
    });
    var none = new Set();
    loose.forEach(function (node) { scan(node, undefined, undefined, none); });

    return { kind: 'Parsed', items: items };
  };

  return __fwaRevision + '+ts' + ts.version;
})()
`;
