import * as path from 'node:path';
import * as ts from 'typescript';
import { projectRoot } from './_bundle';

const toKey = (file: string): string => path.resolve(file).replace(/\\/g, '/').toLowerCase();

/**
 * `npm run typecheck` 와 같은 설정으로 `src` 를 검사하되, 설치되지 않은 패키지와 다른 내용의 파일을
 * 디스크를 바꾸지 않고 흉내 낸다. `src/core` 에서 난 오류만 `파일: 메시지` 로 돌려준다.
 */
export function typecheckCore({
    missingPackages = [],
    replace = {},
}: {
    missingPackages?: string[];
    replace?: Record<string, string>;
}): string[] {
    const { config } = ts.readConfigFile(
        path.join(projectRoot, 'tsconfig.webpack.json'),
        ts.sys.readFile,
    );
    const { options, fileNames } = ts.parseJsonConfigFileContent(config, ts.sys, projectRoot);
    const overrides = new Map(
        Object.entries(replace).map(([file, text]) => [toKey(path.join(projectRoot, file)), text]),
    );
    const host = ts.createCompilerHost({ ...options, noEmit: true });
    const readSource = host.getSourceFile.bind(host);
    host.getSourceFile = (file, languageVersion, ...rest) => {
        const text = overrides.get(toKey(file));
        return text === undefined
            ? readSource(file, languageVersion, ...rest)
            : ts.createSourceFile(file, text, languageVersion);
    };
    host.resolveModuleNameLiterals = (literals, containingFile, redirected, compilerOptions) =>
        literals.map(({ text }) =>
            missingPackages.includes(text)
                ? { resolvedModule: undefined }
                : ts.resolveModuleName(
                      text,
                      containingFile,
                      compilerOptions,
                      host,
                      undefined,
                      redirected,
                  ),
        );
    const inCore = (file: string): boolean =>
        toKey(file).startsWith(toKey(path.join(projectRoot, 'src/core')) + '/');
    const program = ts.createProgram({
        rootNames: fileNames.filter(inCore),
        options: { ...options, noEmit: true },
        host,
    });
    return ts
        .getPreEmitDiagnostics(program)
        .filter(({ file }) => file && inCore(file.fileName))
        .map(
            ({ file, messageText }) =>
                `${path.relative(projectRoot, file!.fileName).replace(/\\/g, '/')}: ${ts.flattenDiagnosticMessageText(messageText, '\n')}`,
        );
}
