# PostgreSQL + PostGIS(위치) + pgvector(의미 검색) + pg_bigm(두 글자 검색) 한 이미지. 결정 일지 20·57번.
#
# 공식 postgres 이미지에서 시작해 확장을 설치한다.
# postgis/postgis 이미지를 안 쓰는 이유: 그 이미지는 인텔(amd64)용만 있어 애플 실리콘 맥에서 느리게 돈다.
# 공식 postgres 이미지는 PostgreSQL 공식 apt 저장소가 이미 등록돼 있어, 확장을 패키지로 바로 받을 수 있다.
#
# pg_bigm: 가게 이름을 두 글자 조각으로 색인한다. pg_trgm(세 글자)은 '국밥'·'딤섬' 같은 두 글자 검색에 색인을 못 쓴다.
# apt 저장소에 없어서 소스를 받아 빌드한다. 버전을 고정하고, 빌드 도구는 설치 뒤 지워 이미지를 키우지 않는다
FROM postgres:17-bookworm

ARG PG_BIGM=1.2-20250903
RUN apt-get update \
 && apt-get install -y --no-install-recommends postgresql-17-postgis-3 postgresql-17-pgvector \
      postgresql-server-dev-17 build-essential curl ca-certificates \
 && curl -fsSL "https://github.com/pgbigm/pg_bigm/archive/refs/tags/v${PG_BIGM}.tar.gz" | tar xz -C /tmp \
 && make -C "/tmp/pg_bigm-${PG_BIGM}" USE_PGXS=1 \
 && make -C "/tmp/pg_bigm-${PG_BIGM}" USE_PGXS=1 install \
 && apt-get purge -y postgresql-server-dev-17 build-essential curl \
 && apt-get autoremove -y \
 && rm -rf "/tmp/pg_bigm-${PG_BIGM}" /var/lib/apt/lists/*
