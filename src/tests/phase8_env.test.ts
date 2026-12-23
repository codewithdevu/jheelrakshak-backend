import test from "node:test";
import assert from "node:assert/strict";
import { extractMongoDatabaseName } from "../config/env.js";

test("1. Extracts DB name from mongodb:// replica-set URI with multiple hosts and query params", () => {
  const uri =
    "mongodb://user%3Apass@host1.mongodb.net:27017,host2.mongodb.net:27017,host3.mongodb.net:27017/jheelrakshak_test?ssl=true&replicaSet=atlas-xyz&authSource=admin";
  assert.equal(extractMongoDatabaseName(uri), "jheelrakshak_test");
});

test("2. Extracts DB name from mongodb+srv:// URI", () => {
  const uri =
    "mongodb+srv://user:pass%40123@cluster0.abcde.mongodb.net/jheelrakshak_test?retryWrites=true&w=majority";
  assert.equal(extractMongoDatabaseName(uri), "jheelrakshak_test");
});

test("3. Distinguishes wrong database name", () => {
  const uri = "mongodb+srv://user:pass@cluster0.mongodb.net/jheelrakshak?retryWrites=true";
  assert.equal(extractMongoDatabaseName(uri), "jheelrakshak");
  assert.notEqual(extractMongoDatabaseName(uri), "jheelrakshak_test");
});

test("4. Returns null for missing database name", () => {
  assert.equal(
    extractMongoDatabaseName("mongodb://host1:27017,host2:27017/?replicaSet=rs0"),
    null
  );
  assert.equal(
    extractMongoDatabaseName("mongodb+srv://user:pass@cluster0.mongodb.net"),
    null
  );
});

test("5. Returns null for invalid MongoDB URI", () => {
  assert.equal(extractMongoDatabaseName("https://example.com/jheelrakshak_test"), null);
  assert.equal(extractMongoDatabaseName("not-a-uri"), null);
});

test("6. Handles special characters in userinfo, single trailing slash, and matching outer quotes while rejecting multi-segment paths", () => {
  assert.equal(
    extractMongoDatabaseName(
      "mongodb+srv://user:pa?ss/word@cluster0.abcde.mongodb.net/jheelrakshak_prod?retryWrites=true&w=majority"
    ),
    "jheelrakshak_prod"
  );
  assert.equal(
    extractMongoDatabaseName(
      "mongodb+srv://user:p@ss/w?rd@cluster0.abcde.mongodb.net/jheelrakshak_prod/?retryWrites=true"
    ),
    "jheelrakshak_prod"
  );
  assert.equal(
    extractMongoDatabaseName(
      "mongodb+srv://user:p@ss/w?rd@cluster0.abcde.mongodb.net/jheelrakshak_prod"
    ),
    "jheelrakshak_prod"
  );
  assert.equal(
    extractMongoDatabaseName(
      '"mongodb+srv://user:pass@cluster0.abcde.mongodb.net/jheelrakshak_prod?retryWrites=true"'
    ),
    "jheelrakshak_prod"
  );
  assert.equal(
    extractMongoDatabaseName(
      "mongodb+srv://user:pass@cluster0.abcde.mongodb.net/jheelrakshak_prod/extra?retryWrites=true"
    ),
    null
  );
  assert.equal(
    extractMongoDatabaseName(
      "mongodb+srv://user:pass@cluster0.abcde.mongodb.net/jheelrakshak_prod//?retryWrites=true"
    ),
    null
  );
  assert.equal(
    extractMongoDatabaseName(
      "mongodb://host1:27017/other_db?next=@evilhost/jheelrakshak_prod"
    ),
    "other_db"
  );
});
