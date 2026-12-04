/**
 * @file expo.ts
 * Expo Router file-based routing conventions, as DATA (`[PAT-EXT-28]`, `[PAT-EXT-77]`).
 *
 * Strictly package-gated on `expo-router` in the owning `DEPLOYMENT_UNIT`'s `package.json`
 * (`resolveInstalledFrameworkVersions`), ensuring Next.js and plain React `app/` directories
 * are never affected.
 *
 * Covers:
 * - `app/<dir>/_layout.<ext>` -> `Expo Layout: {layoutPath}` (`NEXTJS_LAYOUT`, `INGRESS`)
 * - `app/<dir>/+not-found.<ext>` / `+html.<ext>` -> `Expo Screen: {routePath}` (`NEXTJS_PAGE`, `INGRESS`)
 * - `app/<dir>/<route>+api.<ext>` HTTP method exports (`GET`, `POST`, ...) -> `Route Handler: {name}` (`HTTP_ENDPOINT`, `INGRESS`)
 * - `app/<dir>/<screen>.<ext>` default-exported components -> `Expo Screen: {routePath}` (`NEXTJS_PAGE`, `INGRESS`)
 */

import type { ConventionSet } from './types.js';

/** HTTP method exports recognized in Expo Router `*+api.<ext>` server endpoints. */
export const EXPO_API_METHODS = [
  'GET',
  'POST',
  'PUT',
  'DELETE',
  'PATCH',
  'HEAD',
  'OPTIONS',
] as const;

const EXPO_SOURCE_EXT_RE = /\+api(?:\.[A-Za-z0-9]+)+$|\.(?:(?:ios|android|native|web)\.)?(?:tsx|ts|jsx|js)$/i;

/**
 * Derives a normalized Expo Router URL path from a repository-relative file path under `app/`.
 *
 * - Strips everything up to and including `app/`.
 * - Strips platform/source extensions (`.tsx`, `.ios.tsx`, `.web.tsx`, `+api.ts`, ...).
 * - Strips trailing `_layout` or `index` segments.
 * - Removes route-group segments (`(tabs)`, `(auth)`), preserving dynamic (`[id]`, `[...slug]`)
 *   and special (`+not-found`, `+html`) segments.
 *
 * @param relativeFilePath - Repository-relative path of the Expo Router file.
 * @returns Normalized URL route path starting with `/`.
 *
 * @example
 * expoRoutePath('frontend/DemoApp/app/(tabs)/events.tsx') // '/events'
 * expoRoutePath('frontend/DemoApp/app/(tabs)/index.tsx')  // '/'
 * expoRoutePath('frontend/DemoApp/app/events/[id].tsx')   // '/events/[id]'
 * expoRoutePath('frontend/DemoApp/app/api/ping+api.ts')   // '/api/ping'
 */
export function expoRoutePath(relativeFilePath: string): string {
  const normalized = relativeFilePath.replace(/\\/g, '/');
  const afterApp = normalized.replace(/^(?:.*?\/)?app\//, '');
  const withoutExt = afterApp.replace(EXPO_SOURCE_EXT_RE, '');
  const withoutLeafIndexOrLayout = withoutExt.replace(/(?:^|\/)(?:_layout|index)$/, '');
  const withoutGroups = withoutLeafIndexOrLayout
    .replace(/\([^)]+\)\//g, '')
    .replace(/\([^)]+\)$/, '');
  const trimmed = withoutGroups.replace(/^\/+|\/+$/g, '');
  if (!trimmed) return '/';
  return '/' + trimmed;
}

/**
 * Derives an Expo Router layout scope path from a repository-relative `_layout.<ext>` path,
 * preserving route-group segments (`(tabs)`, `(auth)`) so parallel layouts keep distinct IDs.
 *
 * @param relativeFilePath - Repository-relative path of the Expo Router layout file.
 * @returns Layout scope path starting with `/`.
 *
 * @example
 * expoLayoutPath('frontend/DemoApp/app/_layout.tsx')        // '/'
 * expoLayoutPath('frontend/DemoApp/app/(tabs)/_layout.tsx') // '/(tabs)'
 */
export function expoLayoutPath(relativeFilePath: string): string {
  const normalized = relativeFilePath.replace(/\\/g, '/');
  const afterApp = normalized.replace(/^(?:.*?\/)?app\//, '');
  const withoutLayout = afterApp
    .replace(/(?:^|\/)_layout\.(?:(?:ios|android|native|web)\.)?(?:tsx|ts|jsx|js)$/i, '')
    .replace(/^\/+|\/+$/g, '');
  if (!withoutLayout) return '/';
  return '/' + withoutLayout;
}

export const EXPO_CONVENTIONS: ConventionSet = {
  framework: 'expo',

  fileRoles: [
    { role: 'EXPO_LAYOUT', fileName: '_layout', under: 'app' },
    { role: 'EXPO_SPECIAL', fileName: '+not-found', under: 'app' },
    { role: 'EXPO_SPECIAL', fileName: '+html', under: 'app' },
    { role: 'EXPO_API_ROUTE', fileName: '*+api', under: 'app' },
    { role: 'EXPO_SCREEN', fileName: '*', under: 'app' },
  ],
  baseExtensions: [
    'ts',
    'tsx',
    'js',
    'jsx',
    'ios.tsx',
    'ios.ts',
    'android.tsx',
    'android.ts',
    'native.tsx',
    'native.ts',
    'web.tsx',
    'web.ts',
  ],

  rules: [
    {
      id: 'expo.layout',
      roles: ['EXPO_LAYOUT'],
      match: {
        kind: 'defaultExportedFunction',
        requireName: false,
        allowConstAndExportDefault: true,
      },
      emit: {
        type: 'CONTRACT',
        entityType: 'NEXTJS_LAYOUT',
        patternId: 'contract.expo-router-screen-and-layout',
        name: 'Expo Layout: {layoutPath}',
        metadata: {
          routePath: '{routePath}',
          layoutPath: '{layoutPath}',
          componentName: '{componentName}',
          flowRole: 'INGRESS',
          framework: 'expo-router',
        },
      },
      meta: {
        framework: 'expo',
        versions: '>=1.0',
        fixture: 'expo-supabase',
        specRef: 'PAT-EXT-77',
        description:
          'The default-exported component in `app/**/_layout.<ext>` is an Expo Router layout ingress contract.',
      },
    },
    {
      id: 'expo.screen',
      roles: ['EXPO_SCREEN', 'EXPO_SPECIAL'],
      match: {
        kind: 'defaultExportedFunction',
        requireName: false,
        allowConstAndExportDefault: true,
      },
      emit: {
        type: 'CONTRACT',
        entityType: 'NEXTJS_PAGE',
        patternId: 'contract.expo-router-screen-and-layout',
        name: 'Expo Screen: {routePath}',
        metadata: {
          routePath: '{routePath}',
          componentName: '{componentName}',
          flowRole: 'INGRESS',
          framework: 'expo-router',
        },
      },
      meta: {
        framework: 'expo',
        versions: '>=1.0',
        fixture: 'expo-supabase',
        specRef: 'PAT-EXT-77',
        description:
          'The default-exported component in an `expo-router` `app/**` route or special (`+not-found`, `+html`) file is an Expo Screen ingress contract.',
      },
    },
    {
      id: 'expo.api-route',
      roles: ['EXPO_API_ROUTE'],
      match: [
        { kind: 'exportedFunction', names: EXPO_API_METHODS },
        { kind: 'exportedConst', names: EXPO_API_METHODS },
      ],
      emit: {
        type: 'CONTRACT',
        entityType: 'HTTP_ENDPOINT',
        patternId: 'contract.expo-router-screen-and-layout',
        name: 'Route Handler: {name}',
        metadata: {
          routePath: '{routePath}',
          httpMethod: '{name}',
          flowRole: 'INGRESS',
          framework: 'expo-router',
        },
      },
      meta: {
        framework: 'expo',
        versions: '>=2.0',
        fixture: 'expo-supabase',
        specRef: 'PAT-EXT-77',
        description:
          'An exported uppercase HTTP-method handler (`GET`, `POST`, ...) in `app/**/*+api.<ext>` is an Expo Router API endpoint.',
      },
    },
  ],

  derivers: {
    routePath: expoRoutePath,
    layoutPath: expoLayoutPath,
  },

  escapeHatches: [],
};
