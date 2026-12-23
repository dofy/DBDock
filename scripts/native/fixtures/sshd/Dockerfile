# Disposable sshd for native item N6. Build separately after owner approval:
#   docker build -t dbdock-native-sshd:1 scripts/native/fixtures/sshd
# The harness never builds or pulls; it only runs this image on 127.0.0.1.
FROM alpine:3.20
RUN apk add --no-cache openssh-server && adduser -D -s /bin/sh tunnel
COPY sshd_config /etc/ssh/sshd_config
COPY entrypoint.sh /entrypoint.sh
EXPOSE 22
ENTRYPOINT ["/bin/sh", "/entrypoint.sh"]
