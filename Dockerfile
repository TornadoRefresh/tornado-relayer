FROM node:24
WORKDIR /app

COPY package.json yarn.lock .npmrc ./
RUN yarn --frozen-lockfile && yarn cache clean --force
COPY . .

EXPOSE 8000
ENTRYPOINT ["yarn"]
