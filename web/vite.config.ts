import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [tailwindcss(), react()],
  // 打包进网页的开源代码，许可一起放进 dist
  build: { license: { fileName: 'licenses.md' } },
  server: { proxy: { '/api': 'http://localhost:3000' } },
});
