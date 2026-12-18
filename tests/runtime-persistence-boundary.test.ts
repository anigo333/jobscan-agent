import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import * as path from "node:path";
import test from "node:test";
import ts from "typescript";

test("all agent and browser runtime dependencies exclude persistence authority", async () => {
  const runtimeFiles = (
    await Promise.all(
      ["src/agent", "src/browser"].map(async (directory) =>
        (await readdir(directory, { recursive: true }))
          .filter((file) => file.endsWith(".ts"))
          .map((file) => path.resolve(directory, file)),
      ),
    )
  ).flat();
  const visited = new Set<string>();

  const inspect = async (file: string): Promise<void> => {
    if (visited.has(file)) return;
    visited.add(file);
    assert.notEqual(
      file,
      path.resolve("src/store.ts"),
      `runtime dependency graph reaches persistence module: ${file}`,
    );
    const source = await readFile(file, "utf8");
    assert.doesNotMatch(
      source,
      /\b(?:UPDATE|INSERT\s+INTO|DELETE\s+FROM)\s+(?:applications|application_attempts|application_receipts)\b/i,
      `${file} contains direct application persistence SQL`,
    );
    const tree = ts.createSourceFile(
      file,
      source,
      ts.ScriptTarget.Latest,
      true,
    );
    const dependencies: string[] = [];
    const visit = (node: ts.Node) => {
      if (
        (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
        node.moduleSpecifier &&
        ts.isStringLiteral(node.moduleSpecifier)
      )
        dependencies.push(node.moduleSpecifier.text);
      if (
        ts.isImportDeclaration(node) &&
        ts.isStringLiteral(node.moduleSpecifier) &&
        /^node:fs(?:\/promises)?$/.test(node.moduleSpecifier.text)
      ) {
        const bindings = node.importClause?.namedBindings;
        const managedRuntimeOwner =
          file === path.resolve("src/browser/runtime-manager.ts");
        assert.ok(
          bindings &&
            ts.isNamedImports(bindings) &&
            bindings.elements.every(
              (element) =>
                managedRuntimeOwner ||
                (element.propertyName ?? element.name).text === "access",
            ),
          `${file} imports filesystem write authority`,
        );
      }
      if (
        ts.isCallExpression(node) &&
        (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
          (ts.isIdentifier(node.expression) &&
            (node.expression.text === "require" ||
              node.expression.text === "createRequire"))) &&
        node.arguments.length === 1 &&
        ts.isStringLiteral(node.arguments[0])
      )
        dependencies.push(node.arguments[0].text);
      ts.forEachChild(node, visit);
    };
    visit(tree);

    for (const dependency of dependencies) {
      const browserProcessOwner = new Set([
        path.resolve("src/browser/camoufox-bridge.ts"),
        path.resolve("src/browser/playwright-transport.ts"),
        path.resolve("src/browser/runtime-manager.ts"),
      ]);
      assert.doesNotMatch(
        dependency,
        browserProcessOwner.has(file)
          ? /(^|[/:-])(sqlite|store)(?:\.js|\.ts)?$/i
          : /(^|[/:-])(sqlite|store|child_process)(?:\.js|\.ts)?$/i,
        `${file} imports persistence dependency ${dependency}`,
      );
      if (!dependency.startsWith(".")) continue;
      const resolved = path.resolve(
        path.dirname(file),
        dependency.replace(/\.js$/, ".ts"),
      );
      if (resolved.startsWith(path.resolve("src") + path.sep))
        await inspect(resolved);
    }
  };

  for (const file of runtimeFiles) await inspect(file);
});
