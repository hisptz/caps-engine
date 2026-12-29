# [3.9.0](https://github.com/hisptz/caps-engine/compare/v3.8.1...v3.9.0) (2026-12-29)

### Bug Fixes

- fix trend-chart block support with validation in template checks ([1aa20e3](https://github.com/hisptz/caps-engine/commit/1aa20e3a11f497c553bf98dd95b1d3a8042d3d51))

### Features

- add prediction alerts retrieval and bulletin handling ([702db15](https://github.com/hisptz/caps-engine/commit/702db158467e2b9a1a0d8b1bc9a027587510f37b))

## [3.8.1](https://github.com/hisptz/caps-engine/compare/v3.8.0...v3.8.1) (2026-12-26)

### Bug Fixes

- Enhance CHAP onboarding with new geoservice handlers and dataset ingestion ([c6078ea](https://github.com/hisptz/caps-engine/commit/c6078ea1cdba60c0ce16abdd3667958810a728f0))

# [3.8.0](https://github.com/hisptz/caps-engine/compare/v3.7.0...v3.8.0) (2026-12-26)

### Features

- implement STAC collection handling and update climate services with new geoservice integration ([402fd2d](https://github.com/hisptz/caps-engine/commit/402fd2d0d66197ef051f1f10f676be14e32629fe))

# [3.7.0](https://github.com/hisptz/caps-engine/compare/v3.6.0...v3.7.0) (2026-12-21)

### Features

- add approval workflow for connector runs and enhance dataset handling ([5e98cb3](https://github.com/hisptz/caps-engine/commit/5e98cb37c1dfcec98949acc2cfdb4f5351612508))

# [3.6.0](https://github.com/hisptz/caps-engine/compare/v3.5.2...v3.6.0) (2026-12-21)

### Features

- add UID generation utility and integration tests for programmes and bulletin templates ([1496c0f](https://github.com/hisptz/caps-engine/commit/1496c0fb94d992a9f2ccde6e20ef0c378f8ffaff))
- enhance bulletin template management with recipient list validation and update tests ([ec0710a](https://github.com/hisptz/caps-engine/commit/ec0710af7b336d7e3efa880cc3d7c56c3c363a5d))

## [3.5.2](https://github.com/hisptz/caps-engine/compare/v3.5.1...v3.5.2) (2026-12-17)

### Bug Fixes

- enhance connector and merge functionalities with group support ([cb3adf1](https://github.com/hisptz/caps-engine/commit/cb3adf1f95a3422bffd83d4769f545f16443d473))

## [3.5.1](https://github.com/hisptz/caps-engine/compare/v3.5.0...v3.5.1) (2026-12-12)

### Bug Fixes

- enhance job building logic ([93d4dea](https://github.com/hisptz/caps-engine/commit/93d4dea1806906959bd5147af390347fca7ede90))

# [3.5.0](https://github.com/hisptz/caps-engine/compare/v3.4.2...v3.5.0) (2026-12-12)

### Features

- harden API and enhance environment configuration ([#24](https://github.com/hisptz/caps-engine/issues/24)) ([2a09338](https://github.com/hisptz/caps-engine/commit/2a09338d4017f2a33b0a194c5db4563131d97589))

## [3.4.2](https://github.com/hisptz/caps-engine/compare/v3.4.1...v3.4.2) (2026-11-25)

### Bug Fixes

- rename ocs to geoservice ([a315a0d](https://github.com/hisptz/caps-engine/commit/a315a0dbf7ade182d2a698a2af4392bf15ad41c4))

## [3.4.1](https://github.com/hisptz/caps-engine/compare/v3.4.0...v3.4.1) (2026-11-21)

### Bug Fixes

- enhance dhis2 instance push to support reading from previous step's file and improve org unit selection validation ([337de26](https://github.com/hisptz/caps-engine/commit/337de26648c7b0e45c20b80644db62ab645c9c7a))

# [3.4.0](https://github.com/hisptz/caps-engine/compare/v3.3.2...v3.4.0) (2026-11-19)

### Features

- add support for plugin architecture & open climate service pipeline support ([#21](https://github.com/hisptz/caps-engine/issues/21)) ([a3e7e62](https://github.com/hisptz/caps-engine/commit/a3e7e62271bf27472d58a5c19c34c00054619a40))

## [3.3.2](https://github.com/hisptz/caps-engine/compare/v3.3.1...v3.3.2) (2026-11-16)

### Bug Fixes

- add data element period type checks and update related workflows - [#20](https://github.com/hisptz/caps-engine/issues/20)⁠ ([9f35ef7](https://github.com/hisptz/caps-engine/commit/9f35ef7c82d238cee857ccc830eb0f49c968e796))

## [3.3.1](https://github.com/hisptz/caps-engine/compare/v3.3.0...v3.3.1) (2026-11-13)

### Bug Fixes

- update STAC API paths to use new static layout format ([e1c9511](https://github.com/hisptz/caps-engine/commit/e1c95115f93403c7c8b5c59349a03143cdf1928b))

# [3.3.0](https://github.com/hisptz/caps-engine/compare/v3.2.2...v3.3.0) (2026-11-11)

### Features

- support for workflow implementation ([#18](https://github.com/hisptz/caps-engine/issues/18)) ([0466652](https://github.com/hisptz/caps-engine/commit/0466652eb682a38af185e9da3d21d03cefac1a6f))

## [3.2.2](https://github.com/hisptz/caps-engine/compare/v3.2.1...v3.2.2) (2026-11-05)

### Bug Fixes

- update replayDeadMessage tests to handle async operations ([#17](https://github.com/hisptz/caps-engine/issues/17)) ([6ce3ba6](https://github.com/hisptz/caps-engine/commit/6ce3ba6335d13b809c47619b04a8b6cee38c8c51))

## [3.2.1](https://github.com/hisptz/caps-engine/compare/v3.2.0...v3.2.1) (2026-11-05)

### Bug Fixes

- implement health check for caps-worker and refactor AMQP integration for automatic reconnection ([11bad3d](https://github.com/hisptz/caps-engine/commit/11bad3d7399bc83bc60ccf9c50cf188ce043beb0))

# [3.2.0](https://github.com/hisptz/caps-engine/compare/v3.1.2...v3.2.0) (2026-11-04)

### Features

- support for composable pipelines ([0f05ed9](https://github.com/hisptz/caps-engine/commit/0f05ed9ea1f31bfdb6dae89e726417084f124fef))

## [3.1.2](https://github.com/hisptz/caps-engine/compare/v3.1.1...v3.1.2) (2026-10-28)

### Bug Fixes

- read the CHAP job status from the whole job as well as the bare string ([#15](https://github.com/hisptz/caps-engine/issues/15)) ([50d8c3b](https://github.com/hisptz/caps-engine/commit/50d8c3bbbf182ed7d782b17d4cb561b1eb03a36d)), closes [dhis2-chap/chap-core#786](https://github.com/dhis2-chap/chap-core/issues/786)

## [3.1.1](https://github.com/hisptz/caps-engine/compare/v3.1.0...v3.1.1) (2026-10-27)

### Bug Fixes

- notification url bug and improving error handling for rabbitMQ connection ([#14](https://github.com/hisptz/caps-engine/issues/14)) ([a8cd6d3](https://github.com/hisptz/caps-engine/commit/a8cd6d327234d74bb183fbc41102f4522c75731f))

# [3.1.0](https://github.com/hisptz/caps-engine/compare/v3.0.0...v3.1.0) (2026-10-22)

### Features

- Support for notification trigger and pushing data to other instances ([#12](https://github.com/hisptz/caps-engine/issues/12)) ([9ecb035](https://github.com/hisptz/caps-engine/commit/9ecb0354fbc48b288569e1531d53732a953c18f0))

# [3.0.0](https://github.com/hisptz/caps-engine/compare/v2.0.0...v3.0.0) (2026-10-14)

- fix!: name an Open Climate Service export in climate-openeo-create ([616bede](https://github.com/hisptz/caps-engine/commit/616bede4ef82457b3710cf24d68e48c3144fb2ea))

### Bug Fixes

- download the result asset an Open Climate Service job lists ([a5132d6](https://github.com/hisptz/caps-engine/commit/a5132d64463d5248f0c206a5d1d4cff819986a6d))
- skip non-area org units in climate-openeo-create ([9a24bed](https://github.com/hisptz/caps-engine/commit/9a24bed1aa32db01a8d3f22a359bbaf386c5a5f2))

### Features

- implement climate job tracking and management system ([83f901e](https://github.com/hisptz/caps-engine/commit/83f901e7ffe43b0611831c152067a761d80a8677))
- let climate-openeo-create cover the last N days ([d5868d7](https://github.com/hisptz/caps-engine/commit/d5868d78df9e5578bd820ae3e15688b4551b7e85))
- let climate-openeo-create take a data element or an OCS export ([5c5a971](https://github.com/hisptz/caps-engine/commit/5c5a9717b290c23a9104b96ec44edf4cb330ad7e))
- rolling periods for climate-openeo-create ([988d325](https://github.com/hisptz/caps-engine/commit/988d3251a872aede097a87a24d84e62874b5517d))

### BREAKING CHANGES

- climate-openeo-create's config replaces variable.dataElement
  with exportId, the id of an export under exports in the OCS instance config.

# [2.0.0](https://github.com/hisptz/caps-engine/compare/v1.3.0...v2.0.0) (2026-10-06)

- feat!: cross-instance DHIS2 data pull ([48f80dd](https://github.com/hisptz/caps-engine/commit/48f80dd547407daa1cc8a3524a5f971736bad11f))

### BREAKING CHANGES

- adds source-instance pull support for ingesting data from other DHIS2 instances

# [1.3.0](https://github.com/hisptz/caps-engine/compare/v1.2.0...v1.3.0) (2026-09-27)

### Features

- implement Open Climate Service sync handler with configuration and job management ([c6ec234](https://github.com/hisptz/caps-engine/commit/c6ec234c2e0b0e558ad8a501444452f11bb4588b))

# [1.2.0](https://github.com/hisptz/caps-engine/compare/v1.1.0...v1.2.0) (2026-09-23)

### Features

- enhance prediction trigger configuration and error handling in evaluations ([69e7cbc](https://github.com/hisptz/caps-engine/commit/69e7cbc430d02354a8b69374e7da48c5fcb6ac26))

# [1.1.0](https://github.com/hisptz/caps-engine/compare/v1.0.0...v1.1.0) (2026-09-23)

### Features

- add caps_outputs volume for worker and scheduler services ([b4e0884](https://github.com/hisptz/caps-engine/commit/b4e08848b3bd4745c3aa14f67874dce3c2638de3))

# 1.0.0 (2026-09-17)

### Features

- initial release ([a95dcf8](https://github.com/hisptz/caps-engine/commit/a95dcf888ea575f82e991c4ad3dc2d942050585b))
