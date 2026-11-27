FROM node:20-alpine
WORKDIR /app
COPY server.js ./server.js
COPY juomalaskuri.html ./public/index.html
ENV NODE_ENV=production PORT=3000 DATA_DIR=/data
RUN mkdir -p /data/rooms
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s CMD wget -qO- http://127.0.0.1:3000/healthz || exit 1
CMD ["node", "server.js"]
