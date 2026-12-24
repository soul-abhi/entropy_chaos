FROM node:24-alpine

ENV NODE_ENV=production
WORKDIR /app
COPY package.json ./
COPY *.js ./

USER node
EXPOSE 3002
CMD ["node", "index.js"]
