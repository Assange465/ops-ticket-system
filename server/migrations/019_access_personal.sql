-- 入室登记的证件号码、签证和电话。只存加密后的内容，加密和解密在 server/src/access/personal.ts
alter table access_people add column id_sealed text, add column visa_sealed text, add column phone_sealed text;
create index access_people_sealed on access_people (request_id) where id_sealed is not null or visa_sealed is not null or phone_sealed is not null;
