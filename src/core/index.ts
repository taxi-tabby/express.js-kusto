import { registerModuleAliases } from './external/moduleAliases';
import { resolveProjectRoot } from './external/projectRoot';

// 진입점이 이미 등록했다면 무시된다(첫 호출 우선). 배럴을 직접 import 하는 소비자용.
registerModuleAliases(resolveProjectRoot(__dirname));

// Core exports
export { Core, CoreConfig } from '@core/bootstrap/Core';
export { Application, createApplication } from '@core/bootstrap/Application';

// Environment and utilities
export { EnvironmentLoader } from '@lib/config/environmentLoader';
export { ErrorFormatter } from '@lib/http/errors/errorFormatter';
// Thrown HTTP rejection (one envelope for *_VALIDATED and verb-method routes)
export { HttpRejection, rejectionToBody } from '@lib/http/errors/httpRejection';

// Router and utilities
export { ExpressRouter, injectedMiddleware } from '@lib/http/routing/expressRouter';
export { log, logger } from '@ext/winston';
export type { LogEntry, LogOutputOptions } from '@ext/leveledLogger';

// Boot loader failure (a repository/module/middleware load failure refuses boot)
export { BootFailure } from '@lib/data/bootFailure';
export type { BootFailureStage, BootFailureItem } from '@lib/data/bootFailure';
export * from '@ext/util';

// Global middleware policy (정책 스택 — app/routes/middleware.ts 에서 spread 해서 사용)
export { defaultGlobalMiddleware, resolveCorsWhitelist } from '@lib/http/routing/globalMiddleware';
export type { GlobalMiddlewareOptions } from '@lib/http/routing/globalMiddleware';
export { clientIpMiddleware } from '@lib/http/routing/clientIpMiddleware';

// npm cors / cookie-parser / ejs 를 대신하는 내장 구현
export { cors } from '@lib/http/routing/corsMiddleware';
export type { CorsOptions, CorsOptionsDelegate } from '@lib/http/routing/corsMiddleware';
export {
    cookieParser,
    JSONCookie,
    JSONCookies,
    parseCookies,
    signedCookie,
    signedCookies,
} from '@lib/http/routing/cookieMiddleware';
export type { CookieParseOptions } from '@lib/http/routing/cookieMiddleware';
export { ejs, ejsViewEngine } from '@lib/http/views/ejs';
export type { EjsOptions } from '@lib/http/views/ejs';

// Extension system (CoC 확장 — src/app/extensions/ 에서 활성화)
export { defineExtension, isKustoExtension } from '@lib/extensions/extensionTypes';
export type {
    KustoExtension,
    RouterContext,
    RouterMethodImpl,
    ExtensionInitContext,
    ExtensionShutdownContext,
    ExtensionBuildContext,
    ExtensionRuntimeConfig,
} from '@lib/extensions/extensionTypes';
export { extensionRegistry } from '@lib/extensions/extensionRegistry';
export { default as loadExtensions } from '@lib/extensions/loadExtensions';

// Schema API (개발 모드 전용)
export { CrudSchemaRegistry } from '@lib/devtools/schema-api/crudSchemaRegistry';
export { PrismaSchemaAnalyzer } from '@lib/devtools/schema-api/prismaSchemaAnalyzer';
export { SchemaApiRouter } from '@lib/devtools/schema-api/schemaApiRouter';
export { SchemaApiSetup } from '@lib/devtools/schema-api/schemaApiSetup';
export * from '@lib/devtools/schema-api/crudSchemaTypes';

// Validation system
export {
    Validator,
    ValidationResult,
    ValidationError,
    Schema,
    FieldSchema,
} from '@lib/http/validation/validator';
export {
    RequestHandler,
    RequestConfig,
    ResponseConfig,
    ResponseBody,
    ValidatedData,
    ValidatedRequest,
    createValidatedHandler,
    withValidation,
    withFullValidation,
    sendSuccess,
    sendError,
} from '@lib/http/validation/requestHandler';

// Legacy singleton for backward compatibility
export { default as expressApp } from '@core/bootstrap/expressAppSingleton';

// Re-export for convenience
export { default as core } from '@core/bootstrap/Core';
