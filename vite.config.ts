import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const server = `http://127.0.0.1:${process.env.PORT || 4780}`;

export default defineConfig({
  plugins: [react()],
  server: { host: '127.0.0.1', port: 5180, proxy: { '/ws': { target: server, ws: true }, '/health': server } },
});
