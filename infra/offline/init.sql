CREATE SCHEMA oak_defense_control;
CREATE TABLE oak_defense_control.marker(name text PRIMARY KEY);
INSERT INTO oak_defense_control.marker VALUES ('oak_defense_v1');
CREATE ROLE anon NOLOGIN;
CREATE ROLE authenticated NOLOGIN;
CREATE ROLE service_role NOLOGIN;
