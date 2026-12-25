import { Command } from 'commander';
import { runUpdateCheck } from '@core/updater/compare';
import { runUpdate } from '@core/updater/update';
import { generateAndCompress } from '@core/updater/generate';

/** zip 업데이트는 0.4.0 이 마지막이다(docs/07). */
const PACKAGE_NOTICE =
    '\nThe framework is also an npm package. Zip updates end with 0.4.0; preview the switch with:\n' +
    '  npx @expressjs-kusto/core migrate';

/** `kusto update` — 코어를 `src/core` 에 복사해 쓰는 프로젝트용. npm 패키지에는 이 파일과 업데이터가 없다. */
export const updateCommand = new Command('update').description('Framework self-update');

updateCommand
    .command('check')
    .description('Check whether a newer framework release is available')
    .action(async () => {
        await runUpdateCheck();
        console.log(PACKAGE_NOTICE);
    });

updateCommand
    .command('apply')
    .description('Download and apply the latest framework update')
    .option('--dry-run', 'Preview the changes without writing any files')
    .option('-y, --yes', 'Skip confirmation prompts (non-interactive)')
    .option('--package <zip>', 'Apply a local update package instead of downloading (offline)')
    .option('--keep-backup', 'Keep the backup directory after a successful update')
    .action(async (opts) => {
        await runUpdate({
            dryRun: opts.dryRun,
            yes: opts.yes,
            packagePath: opts.package,
            keepBackup: opts.keepBackup,
        });
        console.log(PACKAGE_NOTICE);
    });

updateCommand
    .command('build')
    .description('Build a release update package + file map (maintainers)')
    .action(async () => {
        await generateAndCompress();
    });
