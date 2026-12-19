-- Separate databases for Keycloak and Fineract on the same development server.
-- In production each runs on its own managed PostgreSQL in Egypt.
CREATE DATABASE keycloak OWNER tadfuq;
CREATE DATABASE fineract_tenants OWNER tadfuq;
CREATE DATABASE fineract_default OWNER tadfuq;
