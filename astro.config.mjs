// @ts-check
import { defineConfig } from 'astro/config';
import sitemap from '@astrojs/sitemap';
import { unified } from '@astrojs/markdown-remark';
import rehypeExternalLinks from 'rehype-external-links';
import rehypeSanitize, { defaultSchema } from 'rehype-sanitize';
import remarkMermaid from './src/plugins/remark-mermaid.mjs';
import rehypeTableWrap from './src/plugins/rehype-table-wrap.mjs';

const sanitizeOptions = {
  ...defaultSchema,
  clobberPrefix: '',
  attributes: {
    ...defaultSchema.attributes,
    pre: [
      ...(defaultSchema.attributes?.pre || []),
      'className',
      'style',
      'tabIndex',
      'data*',
    ],
    code: [
      ...(defaultSchema.attributes?.code || []),
      'className',
      'style',
    ],
    span: [
      ...(defaultSchema.attributes?.span || []),
      'className',
      'style',
    ],
  },
};

// https://astro.build/config
export default defineConfig({
  site: 'https://benroberts.io',
  integrations: [sitemap()],
  vite: {
    build: {
      assetsInlineLimit: 0,
      modulePreload: {
        polyfill: false,
      },
    },
  },
  markdown: {
    // Astro 7 defaults to Sätteri; use Unified so remark/rehype plugins apply.
    processor: unified({
      remarkPlugins: [remarkMermaid],
      // Sanitize first, then add target/rel so they are not stripped.
      rehypePlugins: [
        [rehypeSanitize, sanitizeOptions],
        [
          rehypeExternalLinks,
          { target: '_blank', rel: ['noopener', 'noreferrer'] },
        ],
        rehypeTableWrap,
      ],
    }),
    syntaxHighlight: 'shiki',
    shikiConfig: {
      theme: 'github-dark-dimmed',
      langs: [
        'powershell',
        'ps1',
        'bash',
        'shell',
        'bicep',
        'json',
        'yaml',
        'python',
        'typescript',
        'javascript',
        'csharp',
        'sql',
        'dockerfile',
        'xml',
        'html',
        'css',
        'diff',
        'text',
      ],
      wrap: true,
    },
  },
  prefetch: true,
});
