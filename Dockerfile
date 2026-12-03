FROM node:22-alpine
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY index.js ./
COPY lib ./lib
COPY public ./public
ENV PORT=8080 STATE_FILE=/data/state.json
VOLUME /data
EXPOSE 8080
USER node
CMD ["node", "index.js"]
