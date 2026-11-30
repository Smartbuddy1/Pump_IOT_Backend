FROM node:24-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY package*.json ./
RUN npm ci --omit=dev
COPY server.js init_db.js alter_db.js ./
COPY config ./config
COPY controllers ./controllers
COPY middlewares ./middlewares
COPY routes ./routes
COPY services ./services
COPY utils ./utils
COPY validators ./validators
RUN mkdir -p logs && chown node:node logs
USER node
EXPOSE 5000
CMD ["node", "server.js"]
