# The structural check of the refactor: simplejson/decoder.py no longer
# imports the Python 2 compatibility module and names none of its shims.
# The behaviour is checked by the repository's whole suite.
import ast
import sys

with open('simplejson/decoder.py', encoding='utf-8') as file:
    tree = ast.parse(file.read(), 'simplejson/decoder.py')

problems = []
for node in ast.walk(tree):
    if isinstance(node, ast.ImportFrom) and node.module in ('compat', 'simplejson.compat'):
        problems.append('line %d imports from %s' % (node.lineno, node.module))
    if isinstance(node, ast.Import) and any(alias.name == 'simplejson.compat' for alias in node.names):
        problems.append('line %d imports simplejson.compat' % node.lineno)
    if isinstance(node, ast.Name) and node.id in ('PY3', '_PY3', 'unichr', 'unicode'):
        problems.append('line %d names %s' % (node.lineno, node.id))
    if isinstance(node, ast.arg) and node.arg == '_PY3':
        problems.append('line %d has a parameter _PY3' % node.lineno)

for problem in problems:
    print(problem)
print('PASSED' if not problems else 'FAILED: %d problem(s)' % len(problems))
sys.exit(1 if problems else 0)
