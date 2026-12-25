import * as fs from 'fs';
import * as path from 'path';
import { PROJECT_ROOT, MAP_DIR } from './paths';
import { FileMap, checksumFile, DEFAULT_ALGO } from './checksum';

/**
 * .gitignore 파일을 파싱하여 무시할 패턴 목록을 반환합니다.
 * @param gitignorePath .gitignore 파일 경로
 * @returns 무시할 패턴 배열
 */
function parseGitignore(gitignorePath: string): string[] {
    try {
        if (!fs.existsSync(gitignorePath)) {
            console.log('No .gitignore file found');
            return [];
        }

        const content = fs.readFileSync(gitignorePath, 'utf8');
        const patterns: string[] = [];

        for (const line of content.split('\n')) {
            const trimmed = line.trim();
            // 빈 줄이나 주석(#으로 시작)은 무시
            if (trimmed && !trimmed.startsWith('#')) {
                patterns.push(trimmed);
            }
        }

        console.log(`Loaded ${patterns.length} patterns from .gitignore`);
        return patterns;
    } catch (error) {
        console.error('Error parsing .gitignore:', error);
        return [];
    }
}

/**
 * 파일 경로가 .gitignore 패턴에 매치되는지 확인합니다.
 * @param filePath 검사할 파일 경로 (상대 경로)
 * @param patterns .gitignore 패턴 배열
 * @returns 무시해야 하는 파일이면 true
 */
function shouldIgnoreFile(filePath: string, patterns: string[]): boolean {
    // 윈도우 경로 구분자를 슬래시로 변환
    const normalizedPath = filePath.replace(/\\/g, '/');

    let shouldIgnore = false;

    // 패턴을 순서대로 처리 (! 패턴이 이전 매치를 덮어쓸 수 있도록)
    for (const pattern of patterns) {
        let currentPattern = pattern;
        let isNegation = false;

        // ! 로 시작하는 패턴 처리 (부정 패턴)
        if (pattern.startsWith('!')) {
            isNegation = true;
            currentPattern = pattern.substring(1);
        }

        let matches = false;

        // 디렉토리 패턴 (/ 로 끝나는 경우)
        if (currentPattern.endsWith('/')) {
            const dirPattern = currentPattern.slice(0, -1);
            if (normalizedPath.startsWith(dirPattern + '/') || normalizedPath === dirPattern) {
                matches = true;
            }
        } else {
            // 정확한 매치
            if (normalizedPath === currentPattern) {
                matches = true;
            }

            // 디렉토리명 매치 (디렉토리 전체를 무시)
            else if (normalizedPath.startsWith(currentPattern + '/')) {
                matches = true;
            }

            // 와일드카드 처리
            else if (currentPattern.includes('*')) {
                const regexPattern = currentPattern.replace(/\./g, '\\.').replace(/\*/g, '.*');
                const regex = new RegExp('^' + regexPattern + '$');
                if (regex.test(normalizedPath)) {
                    matches = true;
                } else {
                    // 디렉토리 내 파일도 매치
                    const pathParts = normalizedPath.split('/');
                    for (let i = 0; i < pathParts.length; i++) {
                        const subPath = pathParts.slice(i).join('/');
                        if (regex.test(subPath)) {
                            matches = true;
                            break;
                        }
                    }
                }
            }

            // 파일명 매치 (경로의 어느 부분에서든)
            else {
                const pathParts = normalizedPath.split('/');
                if (pathParts.includes(currentPattern)) {
                    matches = true;
                }
            }

            // 확장자 매치
            if (
                !matches &&
                currentPattern.startsWith('*.') &&
                normalizedPath.endsWith(currentPattern.substring(1))
            ) {
                matches = true;
            }
        }

        // 매치된 경우 무시 여부 결정
        if (matches) {
            if (isNegation) {
                shouldIgnore = false; // ! 패턴은 이전 무시를 취소
            } else {
                shouldIgnore = true; // 일반 패턴은 무시
            }
        }
    }

    return shouldIgnore;
}

/** 0.2.x 가 생성하던 타입 파일 — 이제 `kusto generate` 가 `@core/register` 재수출로 바꾼다. */
const GENERATED_FILES = new Set([
    'src/core/lib/types/generated-db-types.ts',
    'src/core/lib/types/generated-injectable-types.ts',
    'src/core/lib/types/generated-repository-types.ts',
]);

const FRAMEWORK_DIRECTORIES = ['src/core', 'docs'];
const FRAMEWORK_FILES = new Set(['src/index.ts', 'bin/kusto.js']);

/** updater 자신. 대소문자를 구분하지 않는 파일시스템에서도 우회되지 않게 소문자로 비교한다. */
const isUpdaterPath = (relativePath: string): boolean =>
    /^src\/core\/updater(\/|$)/.test(relativePath.toLowerCase());

/**
 * 업데이터가 쓰거나 지워도 되는 경로인지 — 소유 경계의 단일 출처.
 *
 * 패키지를 만들 때(analy)와 적용할 때(update) 모두 이 함수를 쓴다. 만들 때만 걸러내면
 * 예전 버전이 만든 패키지나 손상된 패키지가 사용자 파일(`src/app`, `.env` 등)을 덮어쓴다.
 * 허용 목록이므로 여기 없는 루트 파일(Dockerfile, eslint.config.js 등)은 모두 사용자 소유다.
 */
export function isFrameworkOwnedPath(relativePath: string): boolean {
    // `src/core/../app/x` 처럼 정규화하면 달라지는 경로는 받지 않는다.
    if (relativePath.includes('\\') || path.posix.normalize(relativePath) !== relativePath) {
        return false;
    }
    if (isUpdaterPath(relativePath) || GENERATED_FILES.has(relativePath)) return false;
    return (
        FRAMEWORK_FILES.has(relativePath) ||
        FRAMEWORK_DIRECTORIES.some((directory) => relativePath.startsWith(`${directory}/`))
    );
}

/**
 * 파일의 체크섬을 계산합니다(DEFAULT_ALGO = sha256). 실패 시 빈 문자열.
 * 해시 로직은 단일 출처 `./checksum` 에 있다.
 */
function calculateFileChecksum(filePath: string): string {
    return checksumFile(filePath, DEFAULT_ALGO) ?? '';
}

/**
 * 스캔하지 않을 디렉토리인지 — 프레임워크 파일이 있을 수 없는 디렉토리는 들어가지 않는다.
 * @param relativePath 프로젝트 루트 기준 상대 경로(슬래시 정규화)
 */
export function shouldSkipDirectory(dirName: string, relativePath: string): boolean {
    if (['node_modules', '.git', 'dist', 'build'].includes(dirName)) return true;
    if (isUpdaterPath(relativePath)) return true;
    const inside = (parent: string, child: string): boolean =>
        child === parent || child.startsWith(`${parent}/`);
    const holdsFrameworkFiles =
        FRAMEWORK_DIRECTORIES.some(
            (directory) => inside(directory, relativePath) || inside(relativePath, directory),
        ) || [...FRAMEWORK_FILES].some((file) => inside(relativePath, file));
    return !holdsFrameworkFiles;
}

/** 디렉토리를 재귀적으로 스캔해 모든 파일의 절대 경로를 모은다. */
function scanDirectory(dirPath: string, fileList: string[] = [], baseDir?: string): string[] {
    try {
        const items = fs.readdirSync(dirPath);
        const base = baseDir || dirPath;

        for (const item of items) {
            const fullPath = path.join(dirPath, item);
            const stat = fs.statSync(fullPath);

            if (stat.isDirectory()) {
                // 프로젝트 루트 기준 상대 경로로 변환하여 스킵 여부 판정
                const relativePath = path.relative(base, fullPath).replace(/\\/g, '/');

                if (!shouldSkipDirectory(item, relativePath)) {
                    scanDirectory(fullPath, fileList, base);
                }
            } else if (stat.isFile()) {
                fileList.push(fullPath);
            }
        }
    } catch (error) {
        console.error(`Error scanning directory ${dirPath}:`, error);
    }

    return fileList;
}

/**
 * 상위 폴더의 모든 파일을 스캔하여 체크섬과 함께 JSON으로 추출합니다.
 * @param outputDir 출력할 디렉토리 (기본값: './updater/map')
 * @returns 생성된 파일 경로
 */
export function generateFileMap(outputDir: string = MAP_DIR): string {
    try {
        // 스캔 기준은 프로젝트 루트 (updater 가 src/core/updater 로 이동했으므로 SSOT 경로 사용)
        const parentDir = PROJECT_ROOT;
        console.log(`Scanning parent directory: ${parentDir}`);

        // .gitignore 패턴 로드
        const gitignorePath = path.join(parentDir, '.gitignore');
        const gitignorePatterns = parseGitignore(gitignorePath);

        // 모든 파일 스캔
        const allFiles = scanDirectory(parentDir, [], parentDir);
        console.log(`Found ${allFiles.length} files`);

        // 파일 맵 생성
        const fileMap: FileMap = {};
        let processedCount = 0;
        let ignoredCount = 0;

        for (const filePath of allFiles) {
            try {
                // 상대 경로로 변환
                const relativePath = path.relative(parentDir, filePath);
                // 윈도우 경로 구분자를 슬래시로 변환
                const normalizedPath = relativePath.replace(/\\/g, '/');

                // .gitignore 패턴에 매치되는지 확인
                if (shouldIgnoreFile(normalizedPath, gitignorePatterns)) {
                    ignoredCount++;
                    continue;
                }

                // 배포 제외 파일인지 확인
                if (!isFrameworkOwnedPath(normalizedPath)) {
                    ignoredCount++;
                    continue;
                }

                const checksum = calculateFileChecksum(filePath);
                if (checksum) {
                    // algo 를 명시해 적용기가 하위호환(없으면 md5)으로 안전하게 해석하도록 한다.
                    fileMap[normalizedPath] = { checksum, algo: DEFAULT_ALGO };
                    processedCount++;
                }
            } catch (error) {
                console.error(`Error processing file ${filePath}:`, error);
            }
        }

        // 출력 디렉토리 생성
        if (!fs.existsSync(outputDir)) {
            fs.mkdirSync(outputDir, { recursive: true });
            console.log(`Created output directory: ${outputDir}`);
        }

        // 버전 정보 생성
        const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
        const version = `v${timestamp}`;
        const outputFileName = `${version}.json`;
        const outputPath = path.join(outputDir, outputFileName);

        // JSON 파일로 저장
        const jsonContent = JSON.stringify(fileMap, null, 2);
        fs.writeFileSync(outputPath, jsonContent, 'utf8');

        console.log(`File map generated successfully: ${outputPath}`);
        console.log(`Total files processed: ${processedCount}`);
        console.log(`Files ignored by .gitignore: ${ignoredCount}`);

        return outputPath;
    } catch (error) {
        console.error('Error generating file map:', error);
        throw error;
    }
}

/**
 * 파일 맵을 생성하고 실행 정보를 출력합니다.
 */
export function runAnalysis(): void {
    try {
        const outputPath = generateFileMap();
        console.log('\n=== File Analysis Complete ===');
        console.log(`Output file: ${outputPath}`);
        console.log(`Generated at: ${new Date().toISOString()}`);
    } catch (error) {
        console.error('Analysis failed:', error);
        process.exit(1);
    }
}

// 직접 실행 시 분석 수행
if (require.main === module) {
    runAnalysis();
}
