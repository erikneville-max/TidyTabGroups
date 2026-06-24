# Copilot Instructions - Tidy Tabs

This document guides Copilot in understanding the Tidy Tabs Chrome Extension codebase.

## Build, Test, and Lint

### Commands
- **Build for production**: `npm run build` (outputs to `dist/`)
- **Build for development**: `npm run build:dev` (includes source maps)
- **Watch mode**: `npm run watch` (rebuilds on file changes)
- **Run tests**: `npm test` (runs Jest)
- **Run single test**: `npm test -- <test_file_pattern>` (e.g., `npm test -- MyComponent`)
- **Format code**: `npm run style` (runs Prettier on `src/**/*.{ts,tsx}`)
- **Clean build artifacts**: `npm run clean` (removes `dist/`)

### Testing Setup
- **Framework**: Jest with ts-jest
- **Config files**: `jest.config.js` (main), `tsconfig.test.json` (test-specific)
- **Module resolution**: `node` for tests (vs. `bundler` in main tsconfig), required for proper Jest module handling
- **Test files**: Colocated with source (convention: `*.test.ts` or `*.test.tsx`)

## High-Level Architecture

### Extension Entry Points
The extension has 5 separate webpack entry points compiled into individual bundles:

1. **Popup** (`src/Popup/Popup.tsx`) - User-facing popup UI opened from the extension icon
2. **Options** (`src/Options/Options.tsx`) - Settings/configuration page (chrome-extension://xxx/options.html)
3. **Error Popup** (`src/ErrorPopup/ErrorPopup.tsx`) - Error notification UI
4. **Background** (`src/Background/Background.ts`) - Service worker handling core logic and Chrome API interactions
5. **Content Script** (`src/ContentScript/ContentScript.ts`) - Injected script that runs in tab context

Each entry point is compiled to `dist/js/{name}.js`. The Content Script is excluded from the vendor chunk split due to specific isolation requirements.

### Directory Structure

**`src/Background/`** - Core tab management and group automation logic
- `Background.ts` - Service worker entry point
- `Model/` - Data structures and business logic
- `View/` - Chrome API interactions and side effects
- `ViewModel/` - State management between Model and View
- `MouseInPageTracker.ts` - Tab interaction tracking

**`src/Popup/`** - Extension popup UI
- `Popup.tsx` - React component for popup interface

**`src/Shared/`** - Shared utilities used across entry points
- `Database/` - IndexedDB wrapper (idb package)
- `Logger/` - Logging utilities
- `Storage/` - Chrome storage API utilities
- `Types/` - TypeScript type definitions
- `UIComponents/` - Reusable React components
- `ChromeTabOperationRetryHandler/` - Retry logic for Chrome tab operations
- `ChromeWindowMethods/` - Chrome window API utilities
- `Misc/` - Utility functions

**`public/`** - Static assets and HTML templates
- `manifest.json` - Chrome Extension manifest (defines permissions, entry points)
- `*.html` - HTML entry point templates for popup, options, error popup

### Key Technologies
- **TypeScript** (v5) with strict mode enabled
- **React** (v18) for all UI (Popup, Options, Error Popup)
- **Material-UI** (v5) for UI components
- **Emotion** - CSS-in-JS styling used by Material-UI
- **IndexedDB** (via idb package) - Persistent storage for tab groups
- **Webpack 5** - Multi-entry bundler with chunk splitting
- **Chrome Extension APIs** - All interactions typed via `@types/chrome`

## Key Conventions

### Chrome Extension-Specific Patterns

1. **Manifest-Driven Entry Points**
   - All entry points are defined in `public/manifest.json`
   - HTML templates in `public/` provide the DOM context for UI entry points
   - Background script runs continuously; Popup/Options load on demand

2. **Content Script Isolation**
   - Content Script has its own webpack chunk to ensure proper isolation
   - Cannot directly share state with Background script; use message passing
   - Configured via `splitChunks` to exclude from vendor chunk

3. **Message Passing Between Contexts**
   - Background script and Content Script communicate via `chrome.runtime.sendMessage()`
   - Different security contexts require explicit message passing
   - Type safety: Define message types in `src/Shared/Types/`

### TypeScript Configuration

- **Main tsconfig.json**: Uses `moduleResolution: "bundler"` for webpack
- **Test tsconfig.json** (`tsconfig.test.json`): Uses `moduleResolution: "node"` for Jest compatibility
- **Strict mode**: All code must pass `--strict` checks
- **Source maps**: Enabled for debugging bundled code

### Code Organization Patterns

- **Model/View/ViewModel split** in Background: Keeps business logic testable and side effects isolated
- **Shared utilities**: Any code needed by multiple entry points goes in `src/Shared/`
- **UIComponent exports**: In `src/Shared/UIComponents/`, name files to match component name
- **Async operations**: Use modern `async/await` (not callbacks or promises alone)

### React/UI Conventions

- **Material-UI components**: Prefer Material-UI for consistent styling and accessibility
- **Emotion styling**: Use `@emotion/styled` and `@emotion/react` as specified by Material-UI
- **Functional components**: Use React hooks (useState, useEffect, etc.)
- **Component location**: UI components in `src/Popup/`, `src/Options/`, `src/ErrorPopup/`

### Database (IndexedDB) Patterns

- Wrapper in `src/Shared/Database/Database.ts` abstracts idb package
- Always use the typed wrapper, not raw idb calls
- Async operations: `await db.get()`, `await db.put()`, etc.

### Code Style

- **Prettier formatting**: Run `npm run style` before committing
- **File naming**: 
  - React components: PascalCase (e.g., `TabGroup.tsx`)
  - Utilities and classes: PascalCase (e.g., `Logger.ts`, `Database.ts`)
  - Test files: `*.test.ts` or `*.test.tsx`

## Common Tasks

### Adding a New Chrome API Feature
1. Define types in `src/Shared/Types/`
2. Add Chrome API wrapper in `src/Shared/ChromeWindowMethods/` or appropriate Shared utility
3. Use wrapper in Background service worker or Content Script
4. Update manifest.json permissions if needed

### Debugging in Development
- **Build**: `npm run build:dev` creates source maps
- **Background script**: chrome://extensions → DevTools for service worker
- **Popup/Options**: Inspect popup/options window (right-click → Inspect)
- **Content Script**: In tab console (runs in page context)

### Running Tests During Development
- Watch mode: Run `npm run watch` in one terminal, `npm test -- --watch` in another
- Single test file: `npm test -- Background.test`
- Watch tests: `npm test -- --watch`

## File Structure Quick Reference

```
src/
├── Background/        - Service worker (core logic)
├── Popup/             - Extension popup UI
├── Options/           - Settings page
├── ErrorPopup/        - Error notification
├── ContentScript/     - Tab context script
└── Shared/            - Utilities, types, components
    ├── Database/      - IndexedDB wrapper
    ├── Logger/
    ├── Storage/       - Chrome storage API
    ├── Types/         - TypeScript definitions
    ├── UIComponents/  - Reusable React components
    └── [other utilities]

public/
├── manifest.json      - Extension manifest
└── *.html            - Entry point HTML templates

webpack/
├── webpack.common.js  - Shared config
├── webpack.dev.js     - Development config
└── webpack.prod.js    - Production config

dist/
├── js/               - Compiled bundles (popup.js, background.js, etc.)
└── /                 - Static assets from public/
```
