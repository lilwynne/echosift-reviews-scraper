import fs from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";

const projectRoot = new URL("../", import.meta.url);

function resolveProjectFile(pathname) {
  const hasExtension = /\.[a-z0-9]+$/i.test(pathname);
  const normalizedPath = hasExtension ? pathname : `${pathname}.ts`;
  return new URL(normalizedPath, projectRoot).href;
}

export async function resolve(specifier, context, nextResolve) {
  if (specifier === "next/server") {
    return {
      shortCircuit: true,
      url: pathToFileURL(
        new URL("../node_modules/next/server.js", import.meta.url).pathname
      ).href
    };
  }

  if (specifier.startsWith("@/")) {
    return {
      shortCircuit: true,
      url: resolveProjectFile(specifier.slice(2))
    };
  }

  if (
    (specifier.startsWith("./") || specifier.startsWith("../")) &&
    !/\.[a-z0-9]+$/i.test(specifier) &&
    context.parentURL
  ) {
    const candidate = new URL(`${specifier}.ts`, context.parentURL);
    if (fs.existsSync(fileURLToPath(candidate))) {
      return {
        shortCircuit: true,
        url: candidate.href
      };
    }
  }

  return nextResolve(specifier, context);
}

export async function load(url, context, nextLoad) {
  if (url.startsWith("file:") && url.endsWith(".ts")) {
    const filePath = fileURLToPath(url);
    const source = fs.readFileSync(filePath, "utf8");
    const { outputText } = ts.transpileModule(source, {
      compilerOptions: {
        module: ts.ModuleKind.ESNext,
        target: ts.ScriptTarget.ES2022,
        esModuleInterop: true
      },
      fileName: filePath
    });
    return {
      format: "module",
      source: outputText,
      shortCircuit: true
    };
  }

  return nextLoad(url, context);
}
