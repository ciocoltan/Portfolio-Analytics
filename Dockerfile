FROM node:22-alpine
WORKDIR /app
COPY backend/package.json backend/package-lock.json backend/
RUN cd backend && npm ci --omit=dev && npm cache clean --force
COPY . .
ENV NODE_ENV=production PORT=3001
EXPOSE 3001
USER node
CMD ["node", "backend/server.js"]
