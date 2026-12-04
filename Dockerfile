FROM node:22-alpine
WORKDIR /app
COPY server.js xlsx.js fs-api.js cal-api.js ./
COPY public ./public
ENV PORT=3000
EXPOSE 3000
CMD ["node", "server.js"]
