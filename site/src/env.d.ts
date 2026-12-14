/// <reference types="astro/client" />

// Astro 5's client.d.ts imports components/Font.astro, which references this virtual module.
// tsc with @astrojs/ts-content-mapper checks .astro files inside node_modules (skipLibCheck only skips .d.ts).
declare module "virtual:astro:assets/fonts/internal";
