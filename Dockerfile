FROM node:24-slim
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY server.js ./
COPY public ./public
RUN mkdir /data && chown node /data
USER node
ENV DB_FILE=/data/proctor.db
CMD ["node","server.js"]
