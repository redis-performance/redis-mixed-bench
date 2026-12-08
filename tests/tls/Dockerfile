FROM node:24.11.1-bookworm@sha256:9a2ed90cd91b1f3412affe080b62e69b057ba8661d9844e143a6bbd76a23260f
WORKDIR /fixtures
RUN curl -fsSL https://github.com/openssl/openssl/releases/download/openssl-3.5.7/openssl-3.5.7.tar.gz -o openssl.tar.gz \
 && echo 'a8c0d28a529ca480f9f36cf5792e2cd21984552a3c8e4aa11a24aa31aeac98e8  openssl.tar.gz' | sha256sum -c - \
 && tar xzf openssl.tar.gz \
 && cd openssl-3.5.7 \
 && ./Configure --prefix=/opt/test-crypto --libdir=lib no-shared \
 && make -j4 \
 && make install_sw
RUN curl -fsSL https://api.github.com/repos/redis/redis/tarball/58954a2c900ad7456b1e65365e450a059faee9e4 -o redis.tar.gz \
 && echo 'a7ed53ea84aceb9a5c711f92bc6b956cf6716c7565e947e334d0cc47937ff0ce  redis.tar.gz' | sha256sum -c - \
 && mkdir redis \
 && tar xzf redis.tar.gz -C redis --strip-components=1 \
 && make -C redis -j4 BUILD_TLS=yes MALLOC=libc OPENSSL_PREFIX=/opt/test-crypto
ENV OPENSSL=/opt/test-crypto/bin/openssl
ENV REDIS_SERVER=/fixtures/redis/src/redis-server
WORKDIR /work
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY bin ./bin
COPY lib ./lib
COPY tests ./tests
RUN npm run build
CMD ["sh", "tests/tls/run.sh"]
