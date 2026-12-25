import * as path from 'node:path';
import * as ts from 'typescript';
import { projectRoot } from './_bundle';

const toKey = (file: string): string => path.resolve(file).replace(/\\/g, '/').toLowerCase();

/**
 * `npm run typecheck` 와 같은 설정으로 `src/core` 만 검사한다. 생성 파일을 넣지 않으므로 아무것도
 * 등록하지 않은 프로젝트와 같다. 설치되지 않은 패키지도 흉내 낸다. 오류를 `파일: 메시지` 로 돌려준다.
 */
export function typecheckCore({
    missingPackages = [],
}: { missingPackages?: string[] } = {}): string[] {
    const { config } = ts.readConfigFile(
        path.join(projectRoot, 'tsconfig.webpack.json'),
        ts.sys.readFile,
    );
    const { options, fileNames } = ts.parseJsonConfigFileContent(config, ts.sys, projectRoot);
    const host = ts.createCompilerHost({ ...options, noEmit: true });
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
