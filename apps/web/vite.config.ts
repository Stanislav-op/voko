import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vite';
import { PROJECT_NAME } from '@app/shared';

// Puts the product name from the shared constant into index.html.
const projectName = (): Plugin => ({
  name: 'project-name',
  transformIndexHtml: (html) => html.replaceAll('%PROJECT_NAME%', PROJECT_NAME),
});

export default defineConfig({
  plugins: [react(), tailwindcss(), projectName()],
  server: {
    proxy: { '/api': 'http://localhost:3000' },
  },
  build: {
    sourcemap: false,
    // The licences of the third-party code in the bundle, served at /licenses.md.
    license: { fileName: 'licenses.md' },
  },
});
