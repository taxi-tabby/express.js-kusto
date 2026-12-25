const fs = require('fs');
const path = require('path');
const {
    assertUniqueNames,
    toCamelCase,
    toIdentifier,
    toPascalCase,
    toPropertyKey,
} = require('./fnCamelConvert');
const { CONTRACT_MODULE } = require('./generatedOutput');

/**
 * Extract the names of the named `export interface` declarations of a TypeScript file.
 * Uses the TypeScript parser, because the same words also occur in comments and strings.
 */
function extractExportedInterfaces(filePath) {
    const ts = require('typescript');
    try {
        const content = fs.readFileSync(filePath, 'utf8');
        const source = ts.createSourceFile(filePath, content, ts.ScriptTarget.Latest);
        return source.statements
            .filter((statement) => {
                if (!ts.isInterfaceDeclaration(statement)) return false;
                const modifiers = (statement.modifiers ?? []).map((modifier) => modifier.kind);
                return (
                    modifiers.includes(ts.SyntaxKind.ExportKeyword) &&
                    !modifiers.includes(ts.SyntaxKind.DefaultKeyword)
                );
            })
            .map((statement) => statement.name.text);
    } catch (error) {
        console.warn(`Could not read file ${filePath}:`, error.message);
        return [];
    }
}

/**
 * Recursively scan directory for TypeScript files
 */
function scanDirectory(dirPath, basePath = '', modules = []) {
    if (!fs.existsSync(dirPath)) {
        return modules;
    }

    const items = fs.readdirSync(dirPath, { withFileTypes: true });

    for (const item of items) {
        const itemPath = path.join(dirPath, item.name);
        const relativePath = basePath ? `${basePath}/${item.name}` : item.name;

        if (item.isDirectory()) {
            // Recursively scan subdirectories
            scanDirectory(itemPath, relativePath, modules);
        } else if (item.isFile() && item.name.endsWith('.module.ts')) {
            // Only include *.module.ts files
            const fileName = path.basename(item.name, '.ts');
            const cleanFileName = fileName.replace('.module', ''); // Remove .module suffix
            const modulePath = basePath ? `${basePath}/${fileName}` : fileName;

            // Generate property name by converting path to camelCase (without Module suffix)
            const propertyName = basePath
                ? toCamelCase(`${basePath.replace(/\//g, '_')}_${cleanFileName}`)
                : toCamelCase(cleanFileName);

            // Generate unique import alias using full path
            const importAlias = basePath
                ? toPascalCase(`${basePath.replace(/\//g, '_')}_${cleanFileName}_Module`)
                : toPascalCase(`${cleanFileName}_Module`);

            modules.push({
                modulePath,
                propertyName,
                className: toIdentifier(importAlias),
                importPath: modulePath,
                type: 'module',
            });
        } else if (item.isFile() && item.name.endsWith('.middleware.ts')) {
            // Include *.middleware.ts files
            const fileName = path.basename(item.name, '.ts');
            const cleanFileName = fileName.replace('.middleware', ''); // Remove .middleware suffix
            const modulePath = basePath ? `${basePath}/${fileName}` : fileName;

            // Generate property name by converting path to camelCase (without Middleware suffix)
            const propertyName = basePath
                ? toCamelCase(`${basePath.replace(/\//g, '_')}_${cleanFileName}`)
                : toCamelCase(cleanFileName);

            // Generate unique import alias using full path
            const importAlias = basePath
                ? toPascalCase(`${basePath.replace(/\//g, '_')}_${cleanFileName}_Middleware`)
                : toPascalCase(`${cleanFileName}_Middleware`);

            modules.push({
                modulePath,
                propertyName,
                className: toIdentifier(importAlias),
                importPath: modulePath,
                type: 'middleware',
            });
        } else if (item.isFile() && item.name.endsWith('.middleware.interface.ts')) {
            // Include *.middleware.interface.ts files for parameter types
            const fileName = path.basename(item.name, '.ts');
            const cleanFileName = fileName.replace('.middleware.interface', ''); // Remove .middleware.interface suffix
            const modulePath = basePath ? `${basePath}/${fileName}` : fileName;
            const fullPath = path.join(dirPath, item.name);

            // Extract actual exported interface names from the file
            const exportedInterfaces = extractExportedInterfaces(fullPath);

            // Generate property name matching the corresponding middleware name
            // This should match the middleware property name, not a separate camelCase version
            const middlewarePropertyName = basePath
                ? toCamelCase(`${basePath.replace(/\//g, '_')}_${cleanFileName}`)
                : toCamelCase(cleanFileName);

            // One interface per file; the first one is used
            const [actualInterfaceName] = exportedInterfaces;
            if (!actualInterfaceName) {
                throw new Error(`${relativePath} must have a named 'export interface'`);
            }

            modules.push({
                modulePath,
                propertyName: middlewarePropertyName, // This should match the middleware name
                actualInterfaceName,
                className: toIdentifier(
                    toPascalCase(`${basePath.replace(/\//g, '_')}_${cleanFileName}`) +
                        `${actualInterfaceName}Type`,
                ),
                importPath: modulePath,
                type: 'middleware-interface',
            });
        }
    }

    return modules;
}

/** The injectable part of `.kusto/generated/index.ts`: types and lists of modules and middlewares. */
function generateInjectableTypes() {
    const injectablePath = path.join(process.cwd(), 'src', 'app', 'injectable');

    // Recursively scan for all TypeScript modules
    const modules = scanDirectory(injectablePath);
    console.log(
        'Found injectable modules:',
        modules.filter((m) => m.type === 'module').map((m) => m.modulePath),
    );
    console.log(
        'Found middleware modules:',
        modules.filter((m) => m.type === 'middleware').map((m) => m.modulePath),
    );
    console.log(
        'Found middleware interface modules:',
        modules.filter((m) => m.type === 'middleware-interface').map((m) => m.modulePath),
    );

    const moduleEntries = modules.filter((m) => m.type === 'module');
    const middlewareEntries = modules.filter((m) => m.type === 'middleware');
    const middlewareInterfaceEntries = modules.filter((m) => m.type === 'middleware-interface');
    for (const [kind, entries] of [
        ['Module', moduleEntries],
        ['Middleware', middlewareEntries],
        ['Middleware interface', middlewareInterfaceEntries],
    ]) {
        assertUniqueNames(
            kind,
            entries.map((m) => ({ name: m.propertyName, file: m.modulePath })),
        );
    }

    // Middleware -> parameter interface: the interface with the same file name. Without one, the
    // folder's interface, but only when the folder has exactly one (otherwise it would be a guess).
    const folderOf = (modulePath) => path.posix.dirname(modulePath);
    const middlewareParamMapping = {};
    middlewareEntries.forEach((middleware) => {
        const inFolder = middlewareInterfaceEntries.filter(
            (entry) => folderOf(entry.modulePath) === folderOf(middleware.modulePath),
        );
        const match =
            inFolder.find((entry) => entry.modulePath === `${middleware.modulePath}.interface`) ||
            (inFolder.length === 1 ? inFolder[0] : undefined);
        if (match) {
            middlewareParamMapping[middleware.propertyName] = match.propertyName;
        }
    });

    const lines = (entries, toLine) => entries.map((entry) => `${toLine(entry)}\n`).join('');
    const importLine = (entry) =>
        entry.type === 'middleware-interface'
            ? `import type { ${entry.actualInterfaceName} as ${entry.className} } from '@app/injectable/${entry.importPath}';`
            : `import type ${entry.className} from '@app/injectable/${entry.importPath}';`;
    const property = (entry, type) => `    ${toPropertyKey(entry.propertyName)}: ${type};`;
    const loader = (entry) =>
        `  '${entry.propertyName}': () => import('@app/injectable/${entry.importPath}'),`;

    return `// Source: src/app/injectable/

${lines(modules, importLine)}
declare module '${CONTRACT_MODULE}' {
  interface Injectable {
${lines(moduleEntries, (m) => property(m, `InstanceType<typeof ${m.className}>`))}  }
  interface Middleware {
${lines(middlewareEntries, (m) => property(m, `ReturnType<typeof ${m.className}>`))}  }
  interface MiddlewareParams {
${lines(middlewareInterfaceEntries, (m) => property(m, m.className))}  }
  interface MiddlewareParamMapping {
${lines(Object.entries(middlewareParamMapping), ([name, params]) => `    '${name}': '${params}';`)}  }
}

const modules = {
${lines(moduleEntries, loader)}};

const middlewares = {
${lines(middlewareEntries, loader)}};

const middlewareParams = {
${lines(Object.entries(middlewareParamMapping), ([name, params]) => `  '${name}': '${params}',`)}};
`;
}

module.exports = { generateInjectableTypes };
