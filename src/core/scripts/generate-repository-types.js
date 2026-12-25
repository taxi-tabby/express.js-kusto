const fs = require('fs');
const path = require('path');
const { assertUniqueNames, toCamelCase, toIdentifier, toPascalCase } = require('./fnCamelConvert');
const { CONTRACT_MODULE } = require('./generatedOutput');

/**
 * Recursively scan directory for repository TypeScript files
 */
function scanDirectory(dirPath, basePath = '', repositories = []) {
    if (!fs.existsSync(dirPath)) {
        return repositories;
    }

    const items = fs.readdirSync(dirPath, { withFileTypes: true });

    for (const item of items) {
        const itemPath = path.join(dirPath, item.name);
        const relativePath = basePath ? `${basePath}/${item.name}` : item.name;

        if (item.isDirectory()) {
            // Recursively scan subdirectories
            scanDirectory(itemPath, relativePath, repositories);
        } else if (item.isFile() && item.name.endsWith('.repository.ts')) {
            // Only include *.repository.ts files
            const fileName = path.basename(item.name, '.ts');
            const cleanFileName = fileName.replace('.repository', ''); // Remove .repository suffix
            const repositoryPath = basePath ? `${basePath}/${fileName}` : fileName;

            // Generate property name by converting path to camelCase (without Repository suffix)
            const propertyName = basePath
                ? toCamelCase(`${basePath.replace(/\//g, '_')}_${cleanFileName}`)
                : toCamelCase(cleanFileName);

            // Generate unique import alias using full path
            const importAlias = basePath
                ? toPascalCase(`${basePath.replace(/\//g, '_')}_${cleanFileName}_Repository`)
                : toPascalCase(`${cleanFileName}_Repository`);

            repositories.push({
                repositoryPath,
                propertyName,
                className: toIdentifier(importAlias),
                importPath: repositoryPath,
            });
        }
    }

    return repositories;
}

/** The repository part of `.kusto/generated/index.ts`: types and list of repositories. */
function generateRepositoryTypes() {
    const repositories = scanDirectory(path.join(process.cwd(), 'src', 'app', 'repos'));

    assertUniqueNames(
        'Repository',
        repositories.map((r) => ({ name: r.propertyName, file: r.repositoryPath })),
    );

    console.log(
        'Found repository files:',
        repositories.map((r) => r.repositoryPath),
    );

    const lines = (toLine) => repositories.map((r) => `${toLine(r)}\n`).join('');

    return `// Source: src/app/repos/

${lines((r) => `import type ${r.className} from '@app/repos/${r.importPath}';`)}
declare module '${CONTRACT_MODULE}' {
  interface RepositoryTypeMap {
${lines((r) => `    '${r.propertyName}': InstanceType<typeof ${r.className}>;`)}  }
}

const repositories = {
${lines((r) => `  '${r.propertyName}': () => import('@app/repos/${r.importPath}'),`)}};
`;
}

module.exports = { generateRepositoryTypes };
