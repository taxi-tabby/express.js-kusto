const fs = require('fs');
const path = require('path');
const {
    assertUniqueNames,
    toCamelCase,
    toIdentifier,
    toPascalCase,
    toPropertyKey,
} = require('./fnCamelConvert');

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

/**
 * Generate TypeScript types for injectable modules
 */
function generateInjectableTypes() {
    const injectablePath = path.join(process.cwd(), 'src', 'app', 'injectable');

    if (!fs.existsSync(injectablePath)) {
        console.log('Injectable directory not found, creating default types...');
        generateDefaultTypes();
        return;
    }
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

    if (modules.length === 0) {
        generateDefaultTypes();
        return;
    }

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

    // Generate import statements
    const imports = modules
        .map((module) =>
            module.type === 'middleware-interface'
                ? `import { ${module.actualInterfaceName} as ${module.className} } from '@app/injectable/${module.importPath}';`
                : `import ${module.className} from '@app/injectable/${module.importPath}';`,
        )
        .join('\n');
    // Generate module type definitions
    const moduleTypes = moduleEntries
        .map((module) => {
            return `type ${module.className}Type = InstanceType<typeof ${module.className}>;`;
        })
        .join('\n'); // Generate middleware type definitions (middlewares are functions, not classes)
    const middlewareTypes = middlewareEntries
        .map((middleware) => {
            return `type ${middleware.className}Type = ReturnType<typeof ${middleware.className}>;`;
        })
        .join('\n');
    // Combine all type definitions
    const allTypes = [moduleTypes, middlewareTypes].filter((t) => t).join('\n');

    // Generate Injectable interface for modules
    const injectableProperties = moduleEntries
        .map((module) => `  ${toPropertyKey(module.propertyName)}: ${module.className}Type;`)
        .join('\n'); // Generate Middleware interface for middlewares
    const middlewareProperties = middlewareEntries
        .map(
            (middleware) =>
                `  ${toPropertyKey(middleware.propertyName)}: ${middleware.className}Type;`,
        )
        .join('\n');
    // Generate MiddlewareParams interface for middleware parameters
    const middlewareParamProperties = middlewareInterfaceEntries
        .map(
            (middlewareInterface) =>
                `  ${toPropertyKey(middlewareInterface.propertyName)}: ${middlewareInterface.className};`,
        )
        .join('\n');

    // Ensure MiddlewareParams interface is always present (even if empty)
    const middlewareParamsInterface = middlewareParamProperties
        ? `// Middleware parameters interface
export interface MiddlewareParams {
${middlewareParamProperties}
}`
        : `// Middleware parameters interface (empty - no middleware interfaces found)
export interface MiddlewareParams {
  // No middleware parameter interfaces found
  // Add *.middleware.interface.ts files to src/app/injectable/ and regenerate types
}`;

    // Generate module registry for runtime loading
    const moduleRegistry = moduleEntries
        .map(
            (module) =>
                `  '${module.propertyName}': () => import('@app/injectable/${module.importPath}'),`,
        )
        .join('\n');
    // Generate middleware registry for runtime loading
    const middlewareRegistry = middlewareEntries
        .map(
            (middleware) =>
                `  '${middleware.propertyName}': () => import('@app/injectable/${middleware.importPath}'),`,
        )
        .join('\n');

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

    // Generate middleware parameter mapping export (always present)
    const middlewareParamMappingExport =
        Object.entries(middlewareParamMapping).length > 0
            ? Object.entries(middlewareParamMapping)
                  .map(([middlewareName, paramName]) => `  '${middlewareName}': '${paramName}',`)
                  .join('\n')
            : '  // No middleware parameter mappings found';

    const typeDefinition = `// Auto-generated file - DO NOT EDIT MANUALLY
// Source: src/app/injectable/

${imports}

// Type definitions
${allTypes}

// Injectable modules interface
export interface Injectable {
${injectableProperties}
}

// Middleware interface
export interface Middleware {
${middlewareProperties}
}

${middlewareParamsInterface}

// Module registry for dynamic loading
export const MODULE_REGISTRY = {
${moduleRegistry}
} as const;

// Middleware registry for dynamic loading
export const MIDDLEWARE_REGISTRY = {
${middlewareRegistry}
} as const;

// Middleware parameter mapping
export const MIDDLEWARE_PARAM_MAPPING = {
${middlewareParamMappingExport}
} as const;

// Module names type
export type ModuleName = keyof typeof MODULE_REGISTRY;

// Middleware names type
export type MiddlewareName = keyof typeof MIDDLEWARE_REGISTRY;

// Middleware parameter names type
export type MiddlewareParamName = keyof MiddlewareParams;

// Helper type for getting module type by name
export type GetModuleType<T extends ModuleName> = T extends keyof Injectable ? Injectable[T] : never;

// Helper type for getting middleware type by name
export type GetMiddlewareType<T extends MiddlewareName> = T extends keyof Middleware ? Middleware[T] : never;

// Helper type for getting middleware parameter type by name
export type GetMiddlewareParamType<T extends MiddlewareParamName> = T extends keyof MiddlewareParams ? MiddlewareParams[T] : never;
`;

    // Write the generated types to file
    const outputPath = path.join(
        process.cwd(),
        'src',
        'core',
        'lib',
        'types',
        'generated-injectable-types.ts',
    );

    // Ensure directory exists
    const outputDir = path.dirname(outputPath);
    if (!fs.existsSync(outputDir)) {
        fs.mkdirSync(outputDir, { recursive: true });
    }

    fs.writeFileSync(outputPath, typeDefinition, 'utf8');
    console.log('Generated injectable types:', outputPath);
}

/**
 * Generate default types when no injectable modules exist
 */
function generateDefaultTypes() {
    const typeDefinition = `// Auto-generated file - DO NOT EDIT MANUALLY
// Source: src/app/injectable/

// Injectable modules interface (empty - no modules found)
export interface Injectable {
  // No injectable modules found
  // Add TypeScript files to src/app/injectable/ and regenerate types
}

// Middleware interface (empty - no middlewares found)
export interface Middleware {
  // No middleware modules found
  // Add *.middleware.ts files to src/app/injectable/ and regenerate types
}

// Middleware parameters interface (empty - no middleware interfaces found)
export interface MiddlewareParams {
  // No middleware parameter interfaces found
  // Add *.middleware.interface.ts files to src/app/injectable/ and regenerate types
}

// Module registry for dynamic loading (empty)
export const MODULE_REGISTRY = {
  // No modules available
} as const;

// Middleware registry for dynamic loading (empty)
export const MIDDLEWARE_REGISTRY = {
  // No middlewares available
} as const;

// Middleware parameter mapping (empty)
export const MIDDLEWARE_PARAM_MAPPING = {
  // No middleware parameter mappings found
} as const;

// Module names type
export type ModuleName = keyof typeof MODULE_REGISTRY;

// Middleware names type
export type MiddlewareName = keyof typeof MIDDLEWARE_REGISTRY;

// Middleware parameter names type
export type MiddlewareParamName = keyof MiddlewareParams;

// Helper type for getting module type by name
export type GetModuleType<T extends ModuleName> = T extends keyof Injectable ? Injectable[T] : never;

// Helper type for getting middleware type by name
export type GetMiddlewareType<T extends MiddlewareName> = T extends keyof Middleware ? Middleware[T] : never;

// Helper type for getting middleware parameter type by name
export type GetMiddlewareParamType<T extends MiddlewareParamName> = T extends keyof MiddlewareParams ? MiddlewareParams[T] : never;
`;

    const outputPath = path.join(
        process.cwd(),
        'src',
        'core',
        'lib',
        'types',
        'generated-injectable-types.ts',
    );

    // Ensure directory exists
    const outputDir = path.dirname(outputPath);
    if (!fs.existsSync(outputDir)) {
        fs.mkdirSync(outputDir, { recursive: true });
    }

    fs.writeFileSync(outputPath, typeDefinition, 'utf8');
    console.log('Generated default injectable types:', outputPath);
}

// Run the generator
if (require.main === module) {
    try {
        generateInjectableTypes();
        console.log('Injectable types generation completed successfully!');
    } catch (error) {
        console.error('Error generating injectable types:', error.message);
        process.exit(1);
    }
}

module.exports = { generateInjectableTypes };
