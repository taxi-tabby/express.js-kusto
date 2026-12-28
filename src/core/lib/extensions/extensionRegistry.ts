import { log } from '@ext/winston';
import type {
    KustoExtension,
    ExtensionInitContext,
    ExtensionShutdownContext,
    ExtensionBuildContext,
} from '@lib/extensions/extensionTypes';

/** How much longer than the grace a hook may take, to abort and give back what did not finish. */
const SHUTDOWN_SETTLE_MS = 5_000;

/**
 * Singleton store of loaded extensions. The loader (`loadExtensions`) registers each
 * discovered extension here; Core runs the collected `onInit` hooks during boot and the
 * `onShutdown` hooks at the end, and the
 * `kusto` CLI runs the `onBuild` hooks at build time. Router methods are NOT stored here —
 * they are applied directly to `ExpressRouter.prototype` by the loader.
 */
class ExtensionRegistry {
    private static instance: ExtensionRegistry;
    private extensions: KustoExtension[] = [];
    /** Those whose `onInit` has completed; only they have something to shut down. */
    private readonly initialized = new Set<KustoExtension>();

    static getInstance(): ExtensionRegistry {
        if (!ExtensionRegistry.instance) {
            ExtensionRegistry.instance = new ExtensionRegistry();
        }
        return ExtensionRegistry.instance;
    }

    /** Store an extension. Returns false (with a warning) if an extension of the same name already exists. */
    register(extension: KustoExtension): boolean {
        if (this.extensions.some((e) => e.name === extension.name)) {
            log.Warn(`Extension '${extension.name}' is already registered; ignoring duplicate.`);
            return false;
        }
        this.extensions.push(extension);
        return true;
    }

    getAll(): readonly KustoExtension[] {
        return this.extensions;
    }

    /** Run every extension's `onInit` hook in registration order. Re-throws to fail-fast. */
    async runInit(ctx: ExtensionInitContext): Promise<void> {
        for (const ext of this.extensions) {
            try {
                await ext.onInit?.(ctx);
                this.initialized.add(ext);
            } catch (error) {
                log.Error(`Extension '${ext.name}' onInit failed`, { error });
                throw error;
            }
        }
    }

    /**
     * Run every `onShutdown` hook at once and wait for all of them. Never rejects: a hook that fails or
     * does not end in time must not keep the others, or the process, from ending.
     */
    async runShutdown(ctx: ExtensionShutdownContext): Promise<void> {
        const running = new Set<string>();
        const hooks = [...this.initialized].map(async (ext) => {
            if (!ext.onShutdown) return;
            running.add(ext.name);
            try {
                await ext.onShutdown(ctx);
            } catch (error) {
                log.Error(`Extension '${ext.name}' onShutdown failed`, { error });
            } finally {
                running.delete(ext.name);
            }
        });
        let timer: NodeJS.Timeout | undefined;
        const limit = new Promise<void>((resolve) => {
            timer = setTimeout(() => {
                log.Warn('Extensions did not shut down in time', { extensions: [...running] });
                resolve();
            }, ctx.graceMs + SHUTDOWN_SETTLE_MS);
        });
        await Promise.race([Promise.all(hooks), limit]);
        clearTimeout(timer);
    }

    /** Run every extension's `onBuild` hook in registration order. Re-throws to fail-fast. */
    async runBuild(ctx: ExtensionBuildContext): Promise<void> {
        for (const ext of this.extensions) {
            if (!ext.onBuild) continue;
            try {
                await ext.onBuild(ctx);
            } catch (error) {
                log.Error(`Extension '${ext.name}' onBuild failed`, { error });
                throw error;
            }
        }
    }

    /** Test-only: drop all registered extensions. */
    clear(): void {
        this.extensions = [];
        this.initialized.clear();
    }
}

export const extensionRegistry = ExtensionRegistry.getInstance();
