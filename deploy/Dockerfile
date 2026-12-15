# Imagen del motor de farming (sin dependencias fuera de package.json). Contexto de construcción: la raíz del repo.
FROM node:22-slim
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY server ./server
COPY public/tg ./public/tg
COPY scripts ./scripts
# la base SQLite vive en un volumen (/data), con el usuario sin privilegios como dueño
RUN mkdir /data && chown node:node /data
USER node
CMD ["node", "server/engine/main.js"]
