FROM node:20-alpine AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY . .
RUN npm run build

FROM node:20-alpine AS runtime
ENV NODE_ENV=production PORT=3001 DATA_DIR=/app/data
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY --from=build /app/server.mjs ./server.mjs
COPY --from=build /app/src/server ./src/server
COPY --from=build /app/dist ./dist
EXPOSE 3001
VOLUME ["/app/data"]
CMD ["node", "server.mjs"]
