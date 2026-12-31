FROM node:22-alpine
WORKDIR /lab
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY auth.mjs gateway.mjs verify.mjs ./
COPY public ./public
USER node
EXPOSE 3000
CMD ["node", "gateway.mjs"]
