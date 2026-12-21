-- Fixture data for the OGC conformance suites (scripts/ogc-conformance.sh), run
-- as the database owner on a database prepared like deploy/postgres/initdb. CI
-- (the ogc-conformance job) loads it, then registers both tables as public
-- layers with a time attribute (observed, updated).
--
-- Every collection the Features suite tests must hold features, with some in each
-- box its bbox tests use: the whole extent, around Greenwich (-1.5,50,1.5,53),
-- Ecuador (-80,-5,-70,5), across the antimeridian (177,65,-177,70) and near each
-- pole (-180,85,180,90 and -180,-90,180,-85). The Tiles suite reads tile 0/0/0.

CREATE TABLE public.conf_places (
  id integer PRIMARY KEY,
  name text NOT NULL,
  population integer,
  capital boolean,
  founded date,
  observed timestamptz NOT NULL,
  geom geometry(Point, 4326) NOT NULL
);
INSERT INTO public.conf_places
SELECT i, 'place ' || i, i * 1000, i % 5 = 0,
  date '1900-01-01' + (i * 997),
  timestamptz '2020-01-01T00:00:00Z' + make_interval(days => i * 11),
  ST_SetSRID(ST_MakePoint(-170 + (i * 13.7)::numeric % 340, -60 + (i * 7.3)::numeric % 120), 4326)
FROM generate_series(1, 40) AS i;
INSERT INTO public.conf_places VALUES
  (41, 'greenwich', 500, false, '1950-05-05', '2020-06-01T12:00:00Z', 'SRID=4326;POINT(0 51.5)'),
  (42, 'equator', 600, false, '1960-06-06', '2020-07-01T12:00:00Z', 'SRID=4326;POINT(-75 0)'),
  (43, 'east of the antimeridian', 700, false, '1970-07-07', '2020-08-01T12:00:00Z', 'SRID=4326;POINT(179 67)'),
  (44, 'west of the antimeridian', 800, false, '1980-08-08', '2020-09-01T12:00:00Z', 'SRID=4326;POINT(-178.5 68)'),
  (45, 'north', 900, false, '1990-09-09', '2020-10-01T12:00:00Z', 'SRID=4326;POINT(10 87)'),
  (46, 'south', 1000, true, '2000-10-10', '2020-11-01T12:00:00Z', 'SRID=4326;POINT(-10 -87)');

CREATE TABLE public.conf_areas (
  gid integer PRIMARY KEY,
  label text,
  area_class text,
  updated timestamptz NOT NULL,
  geom geometry(Polygon, 4326) NOT NULL
);
INSERT INTO public.conf_areas
SELECT i, 'area ' || i, (ARRAY['a', 'b', 'c'])[1 + i % 3],
  timestamptz '2021-06-01T00:00:00Z' + make_interval(days => i * 7),
  ST_MakeEnvelope(-150 + i * 20, -40 + i * 5, -145 + i * 20, -35 + i * 5, 4326)
FROM generate_series(1, 12) AS i;
INSERT INTO public.conf_areas VALUES
  (13, 'greenwich', 'a', '2021-09-01T00:00:00Z', ST_MakeEnvelope(-0.5, 51, 0.5, 52, 4326)),
  (14, 'equator', 'b', '2021-09-08T00:00:00Z', ST_MakeEnvelope(-76, -1, -74, 1, 4326)),
  (15, 'antimeridian', 'c', '2021-09-15T00:00:00Z', ST_MakeEnvelope(178, 66, 179.5, 69, 4326)),
  (16, 'north', 'a', '2021-09-22T00:00:00Z', ST_MakeEnvelope(0, 86, 20, 88, 4326)),
  (17, 'south', 'b', '2021-09-29T00:00:00Z', ST_MakeEnvelope(-20, -88, 0, -86, 4326));

ANALYZE public.conf_places;
ANALYZE public.conf_areas;
GRANT USAGE ON SCHEMA public TO karta_app;
GRANT SELECT ON public.conf_places, public.conf_areas TO karta_app;
