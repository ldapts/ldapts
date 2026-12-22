# LDAPts

[![NPM version](https://img.shields.io/npm/v/ldapts.svg?style=flat)](https://npmjs.org/package/ldapts)
[![node version](https://img.shields.io/node/v/ldapts.svg?style=flat)](https://nodejs.org)
[![Known Vulnerabilities](https://snyk.io/test/npm/ldapts/badge.svg)](https://snyk.io/test/npm/ldapts)

Providing an API to access LDAP directory servers from Node.js programs.

## Table of Contents

- [API Details](#api-details)
  - [Create a client](#create-a-client)
  - [Specifying Controls](#specifying-controls)
    - [Password policy](#password-policy)
  - [bind](#bind)
  - [startTLS](#starttls)
  - [add](#add)
  - [compare](#compare)
  - [del](#del)
  - [exop](#exop)
  - [modify](#modify)
    - [Change](#change)
  - [modifyDN](#modifydn)
  - [search](#search)
    - [Filter Strings](#filter-strings)
    - [Return buffer for specific attribute](#return-buffer-for-specific-attribute)
  - [searchPaginated](#searchpaginated)
  - [unbind](#unbind)
- [Usage Examples](#usage-examples)
  - [Authenticate example](#authenticate-example)
  - [Search example](#search-example)
  - [Delete Active Directory entry example](#delete-active-directory-entry-example)
- [Configuring Secure Connections](#configuring-secure-connections)
- [Common Errors](#common-errors)
- [Development](#development)
  - [Start test OpenLDAP server](#start-test-openldap-server)
  - [Close test OpenLDAP server](#close-test-openldap-server)

## API details

### Create a client

The code to create a new client looks like:

```ts
import { Client } from 'ldapts';

const client = new Client({
  url: 'ldaps://ldap.jumpcloud.com',
  timeout: 0,
  connectTimeout: 0,
  tlsOptions: {
    minVersion: 'TLSv1.2',
  },
  strictDN: true,
});
```

You can use `ldap://` or `ldaps://`; the latter would connect over SSL (note
that this will not use the LDAP TLS extended operation, but literally an SSL
connection to port 636, as in LDAP v2). The full set of options to create a
client is:

| Attribute                | Description                                                                                                 |
| ------------------------ | ----------------------------------------------------------------------------------------------------------- |
| `url`                    | A valid LDAP URL (proto/host/port only)                                                                     |
| `timeout`                | Milliseconds client should let operations live for before timing out (Default: Infinity)                    |
| `connectTimeout`         | Milliseconds to wait for a connection, and for its TLS handshake (Default: OS limit for TCP, none for TLS)  |
| `tlsOptions`             | TLS [connect() options](https://nodejs.org/api/tls.html#tls_tls_connect_options_callback)                   |
| `strictDN`               | Force strict DN parsing for client methods (Default is true)                                                |
| `createConnection`       | Custom connection factory for `ldap://` URLs. Called with the parsed port and host (Default: `net.connect`) |
| `createSecureConnection` | Custom connection factory for `ldaps://` URLs and `startTLS()` upgrades (Default: `tls.connect`)            |
| `autoRebind`             | Automatically replay the last successful bind after the connection is re-established (Default: false)       |

#### Custom connection factories

If you need control over how the underlying socket is created — a proxied or tunneled
connection, a Unix socket, a pre-established socket, or a non-Node transport — pass a
`createConnection` (for `ldap://`) and/or `createSecureConnection` (for `ldaps://` and
`startTLS()`) function. When omitted, the client uses `net.connect`/`tls.connect` as before.

```ts
import * as net from 'node:net';
import { Client } from 'ldapts';

const socket = net.connect(389, '192.168.2.163');

const client = new Client({
  url: 'ldap://192.168.2.163:389',
  createConnection: () => socket,
});
```

Note that the client transparently reconnects when it is used after being unbound or after the
server closes the connection, so the factory may be invoked more than once and should generally
create a fresh connection per call.

#### Automatic rebind

The client transparently reconnects when an operation is issued after the server closed the
connection (idle timeout, restart, network hiccup). By default that new connection is
**unauthenticated**, which historically required this workaround before every operation:

```ts
if (!client.isConnected) {
  await client.bind(bindDN, password);
}
```

With `autoRebind: true`, the client remembers the last successful `bind()` and replays it
automatically after reconnecting:

```ts
const client = new Client({
  url: 'ldap://localhost:389',
  autoRebind: true,
});

await client.bind(bindDN, password);
// ...hours later, after the server dropped the connection...
const result = await client.search(searchDN); // reconnects and rebinds automatically
```

You can also check the current authentication state with `client.isBound`, which becomes `false`
whenever the connection is closed or re-established.

Things to be aware of:

- The bind credentials are kept in memory for the lifetime of the client. `unbind()` clears them.
- Sessions upgraded with `startTLS()` are not automatically rebound: the replayed bind would be
  sent before the fresh connection could be upgraded again, so credentials bound after a
  `startTLS()` upgrade are never cached. Call `startTLS()` and then `bind()` again.

### Specifying Controls

Single or an array of `Control` objects can be added to various operations like the following:

```ts
import { Control } from 'ldapts/controls';

const { searchEntries, searchReferences } = await client.search(
  searchDN,
  {
    filter: '(mail=peter.parker@marvel.com)',
  },
  new Control('1.2.840.113556.1.4.417'),
);
```

You can also subclass `Control` for finer control over how data is parsed and written.
Look at [PagedResultsControl](src/controls/PagedResultsControl.ts) for an example.

Response controls are parsed into the `Control` instance sent with the request, so keep a reference to it and read it
once the operation settles.

When the server answers under a different OID than the request, pass `responseType` so the response is still routed
to your instance:

```ts
class MyControl extends Control {
  public constructor() {
    super('1.2.3.4', { responseType: '1.2.3.5' });
  }

  // writeControl() encodes the request; parseControl() decodes the response
}
```

#### Password policy

`PasswordPolicyControl` implements the [password policy control](https://datatracker.ietf.org/doc/html/draft-behera-ldap-password-policy-10#section-6.2)
(OID `1.3.6.1.4.1.42.2.27.8.5.1`). Send an instance with `bind()` or `modify()`, then read `value` from that instance.
The server fills it in whether or not the operation succeeds, so read it after catching any error:

```ts
import { PasswordPolicyControl, PasswordPolicyError } from 'ldapts';

const control = new PasswordPolicyControl();
try {
  await client.bind('cn=root', 'secret', control);

  // `graceAuthNsRemaining` and `timeBeforeExpiration` are only set when the server warns about the password
  if (control.value?.graceAuthNsRemaining != null) {
    console.log(`${control.value.graceAuthNsRemaining} grace logins left`);
  }
} catch (ex) {
  if (control.value?.error === PasswordPolicyError.AccountLocked) {
    console.log('Account is locked');
  }

  throw ex;
}
```

`value.error` is one of the `PasswordPolicyError` codes: `PasswordExpired`, `AccountLocked`, `ChangeAfterReset`,
`PasswordModNotAllowed`, `MustSupplyOldPassword`, `InsufficientPasswordQuality`, `PasswordTooShort`,
`PasswordTooYoung`, or `PasswordInHistory`. Servers may send codes outside of that list.

### bind

`bind(dnOrSaslMechanism, [password], [controls])`

Performs a bind operation against the LDAP server.

Arguments:

| Argument                              | Description                                                                                                     |
| ------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `dnOrSaslMechanism` (string)          | The name (DN) of the directory object that the client wishes to bind as or the SASL mechanism (PLAIN, EXTERNAL) |
| `[password]` (string)                 | Password for the target bind DN. For SASL this is instead an optional set of encoded SASL credentials.          |
| `[controls]` (Control&#124;Control[]) | Optional `Control` object or array of `Control` objects                                                         |

Simple Example:

```ts
await client.bind('cn=root', 'secret');
```

SASL Example:

```ts
// No credentials
await client.bind('EXTERNAL');

// With credentials
const credentials = '...foo...';
await client.bind('PLAIN', credentials);
```

### startTLS

`startTLS(options, [controls])`

Performs a StartTLS extended operation against the LDAP server to initiate a TLS-secured communication channel over an
otherwise clear-text connection.

Arguments:

| Argument                              | Description                                                                               |
| ------------------------------------- | ----------------------------------------------------------------------------------------- |
| `options` (object)                    | TLS [connect() options](https://nodejs.org/api/tls.html#tls_tls_connect_options_callback) |
| `[controls]` (Control&#124;Control[]) | Optional `Control` object or array of `Control` objects                                   |

Example:

```ts
await client.startTLS({
  ca: [fs.readFileSync('mycacert.pem')],
});
```

After the first `startTLS()` call, the StartTLS request is the only one the client sends without TLS. If the upgrade
fails, the connection closes, or you call `unbind()`, other operations reject until you call `startTLS()` again. Then
call `bind()` again if you need to authenticate. To connect without TLS, create a new `Client`.

The server's certificate must include the host name or IP address from the client's `url`. If the certificate uses a
different one, pass it as `servername` for a name, or `host` for an IP address.

Set `connectTimeout` to stop waiting for a TLS handshake that never finishes. Calling `startTLS()` while another
`startTLS()` call is still running rejects.

### add

`add(dn, entry, [controls])`

Performs an add operation against the LDAP server.

Allows you to add an entry (as a js object or array of Attributes), and as always,
controls are optional.

Arguments:

| Argument                              | Description                                             |
| ------------------------------------- | ------------------------------------------------------- |
| `dn` (string)                         | The DN of the entry to add                              |
| `entry` (object&#124;Attribute[])     | The set of attributes to include in that entry          |
| `[controls]` (Control&#124;Control[]) | Optional `Control` object or array of `Control` objects |

Example:

```ts
var entry = {
  cn: 'foo',
  sn: 'bar',
  email: ['foo@bar.com', 'foo1@bar.com'],
  objectclass: 'fooPerson',
};
await client.add('cn=foo, o=example', entry);
```

### compare

`compare(dn, attribute, value, [controls])`

Performs an LDAP compare operation with the given attribute and value against
the entry referenced by dn.

Arguments:

| Argument                              | Description                                                             |
| ------------------------------------- | ----------------------------------------------------------------------- |
| `dn` (string)                         | The DN of the entry in which the comparison is to be made               |
| `attribute` (string)                  | The Name of the attribute in which the comparison is to be made         |
| `value` (string)                      | The Attribute Value Assertion to try to find in the specified attribute |
| `[controls]` (Control&#124;Control[]) | Optional `Control` object or array of `Control` objects                 |

Returns:
`(boolean)`: Returns `true` if the target entry exists and does contain the specified attribute value; otherwise `false`

Example:

```ts
const hasValue = await client.compare('cn=foo, o=example', 'sn', 'bar');
```

### del

`del(dn, [controls])`

Deletes an entry from the LDAP server.

Arguments:

| Argument                              | Description                                             |
| ------------------------------------- | ------------------------------------------------------- |
| `dn` (string)                         | The DN of the entry to delete                           |
| `[controls]` (Control&#124;Control[]) | Optional `Control` object or array of `Control` objects |

Example:

```ts
await client.del('cn=foo, o=example');
```

### exop

`exop(oid, [value], [controls])`

Performs an LDAP extended operation against an LDAP server.

Arguments:

| Argument                              | Description                                             |
| ------------------------------------- | ------------------------------------------------------- |
| `oid` (string)                        | Object identifier representing the type of request      |
| `[value]` (string)                    | Optional value - based on the type of operation         |
| `[controls]` (Control&#124;Control[]) | Optional `Control` object or array of `Control` objects |

Example (performs an LDAP 'whoami' extended op):

```ts
const { value } = await client.exop('1.3.6.1.4.1.4203.1.11.3');
```

### modify

`modify(name, changes, [controls])`

Performs an LDAP modify operation against the LDAP server. This API requires
you to pass in a `Change` object, which is described below. Note that you can
pass in a single `Change` or an array of `Change` objects.

Arguments:

| Argument                              | Description                                             |
| ------------------------------------- | ------------------------------------------------------- |
| `dn` (string)                         | The DN of the entry to modify                           |
| `changes` (Change&#124;Change[])      | The set of changes to make to the entry                 |
| `[controls]` (Control&#124;Control[]) | Optional `Control` object or array of `Control` objects |

Example (update multiple attributes):

```ts
import { Attribute, Change } from 'ldapts';

await client.modify('cn=foo, o=example', [
  new Change({ operation: 'replace', modification: new Attribute({ type: 'title', values: ['web tester'] }) }),
  new Change({ operation: 'replace', modification: new Attribute({ type: 'displayName', values: ['John W Doe'] }) }),
]);
```

Example (update binary attribute):

```ts
import { Attribute, Change } from 'ldapts';

const thumbnailPhotoBuffer = await fs.readFile(path.join(__dirname, './groot_100.jpg'));

var change = new Change({
  operation: 'replace',
  modification: new Attribute({
    type: 'thumbnailPhoto;binary',
    values: [thumbnailPhotoBuffer],
  }),
});

await client.modify('cn=foo, o=example', change);
```

#### Change

`Change({ operation, modification })`

A `Change` object maps to the LDAP protocol of a modify change, and requires you
to set the `operation` and `modification`.

Arguments:

| Argument                                   | Description                                 |
| ------------------------------------------ | ------------------------------------------- |
| `operation` (replace&#124;add&#124;delete) | _See table below_                           |
| `modification` (Attribute)                 | Attribute details to add, remove, or update |

Operations:

| Value     | Description                                                                                                           |
| --------- | --------------------------------------------------------------------------------------------------------------------- |
| `replace` | Replaces the attribute referenced in `modification`. If the modification has no values, it is equivalent to a delete. |
| `add`     | Adds the attribute value(s) referenced in `modification`. The attribute may or may not already exist.                 |
| `delete`  | Deletes the attribute (and all values) referenced in `modification`.                                                  |

### modifyDN

`modifyDN(dn, newDN, [controls])`

Performs an LDAP modifyDN (rename) operation against an entry in the LDAP
server. A couple points with this client API:

- There is no ability to set "keep old dn." It's always going to flag the old
  dn to be purged.
- The client code will automatically figure out if the request is a "new
  superior" request ("new superior" means move to a different part of the tree,
  as opposed to just renaming the leaf).

<!-- markdownlint-disable line-length -->

Arguments:

| Argument                              | Description                                                                                                                                                                                                                                                        |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `dn` (string)                         | The DN of the entry to rename                                                                                                                                                                                                                                      |
| `newDN` (string)                      | The new RDN to use assign to the entry. It may be the same as the current RDN if you only intend to move the entry beneath a new parent. If the new RDN includes any attribute values that aren’t already in the entry, the entry will be updated to include them. |
| `[controls]` (Control&#124;Control[]) | Optional `Control` object or array of `Control` objects                                                                                                                                                                                                            |

<!-- markdownlint-enable line-length -->

Example:

```ts
await client.modifyDN('cn=foo, o=example', 'cn=bar');
```

### search

`search(baseDN, options, [controls])`

Performs a search operation against the LDAP server.

The search operation is more complex than the other operations, so this one
takes an `options` object for all the parameters.

Arguments:

| Argument                              | Description                                                      |
| ------------------------------------- | ---------------------------------------------------------------- |
| `baseDN` (string)                     | The base of the subtree in which the search is to be constrained |
| `options` (object)                    | _See table below_                                                |
| `[controls]` (Control&#124;Control[]) | Optional `Control` object or array of `Control` objects          |

<!-- markdownlint-disable line-length no-inline-html -->

Options:

| Attribute                                      | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| [scope=sub] (string)                           | <ul><li>`base` - Indicates that only the entry specified as the search base should be considered. None of its subordinates will be considered.</li><li>`one` - Indicates that only the immediate children of the entry specified as the search base should be considered. The base entry itself should not be considered, nor any descendants of the immediate children of the base entry.</li><li>`sub` - Indicates that the entry specified as the search base, and all of its subordinates to any depth, should be considered.</li><li>`children` - Indicates that the entry specified by the search base should not be considered, but all of its subordinates to any depth should be considered.</li></ul>                                                                                                                                                                                                                            |
| [filter=(objectclass=*)] (string&#124;Filter)  | The filter of the search request. It must conform to the LDAP filter syntax specified in RFC4515                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| [derefAliases=never] (string)                  | <ul><li>`never` - Never dereferences entries, returns alias objects instead. The alias contains the reference to the real entry.</li><li>`always` - Always returns the referenced entries, not the alias object.</li><li>`search` - While searching subordinates of the base object, dereferences any alias within the search scope. Dereferenced objects become the bases of further search scopes where the Search operation is also applied by the server. The server should eliminate duplicate entries that arise due to alias dereferencing while searching.</li><li>`find` - Dereferences aliases in locating the base object of the search, but not when searching subordinates of the base object.</li></ul>                                                                                                                                                                                                                      |
| [returnAttributeValues=true] (boolean)         | If true, attribute values should be included in the entries that are returned; otherwise entries that match the search criteria should be returned containing only the attribute descriptions for the attributes contained in that entry but should not include the values for those attributes.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| [sizeLimit=0] (number)                         | The maximum number of entries that should be returned from the search. A value of zero indicates no limit. Note that the server may also impose a size limit for the search operation, and in that case the smaller of the client-requested and server-imposed size limits will be enforced.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| [timeLimit=10] (number)                        | The maximum length of time, in seconds, that the server should spend processing the search. A value of zero indicates no limit. Note that the server may also impose a time limit for the search operation, and in that case the smaller of the client-requested and server-imposed time limits will be enforced.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| [paged=false] (boolean&#124;SearchPageOptions) | Used to allow paging and specify the page size. Note that even with paged options the result will contain all of the search results. If you need to paginate over results have a look at to [searchPaginated](#searchpaginated) method.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| [attributes=] (string[])                       | A set of attributes to request for inclusion in entries that match the search criteria and are returned to the client. If a specific set of attribute descriptions are listed, then only those attributes should be included in matching entries. The special value “_” indicates that all user attributes should be included in matching entries. The special value “+” indicates that all operational attributes should be included in matching entries. The special value “1.1” indicates that no attributes should be included in matching entries. Some servers may also support the ability to use the “@” symbol followed by an object class name (e.g., “@inetOrgPerson”) to request all attributes associated with that object class. If the set of attributes to request is empty, then the server should behave as if the value “_” was specified to request that all user attributes be included in entries that are returned. |
| [explicitBufferAttributes=] (string[])         | List of explicit attribute names to return as Buffer objects                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |

<!-- markdownlint-enable line-length no-inline-html -->

Example:

```ts
const { searchEntries, searchReferences } = await client.search(searchDN, {
  filter: '(mail=peter.parker@marvel.com)',
});
```

Please see [Client tests](https://github.com/ldapts/ldapts/blob/master/tests/Client.tests.ts) for more search examples

### searchPaginated

`search(baseDN, options, [controls])`

Performs a search operation against the LDAP server and retrieve results in a paginated way.

The searchPagination the same `options` with [search](#search) method but returns an iterator.

Example:

```ts
const paginator = client.searchPaginated('o=5be4c382c583e54de6a3ff52,dc=jumpcloud,dc=com', {
  filter: 'objectclass=*',
  paged: {
    pageSize: 10,
  },
});

let total = 0;
for await (const searchResult of paginator) {
  total += searchResult.searchEntries.length;
  console.log(searchResult.searchEntries);
}

console.log(`total results: ${total}`);
```

#### Filter Strings

The easiest way to write search filters is to write them compliant with RFC2254,
which is "The string representation of LDAP search filters."

Assuming you don't really want to read the RFC, search filters in LDAP are
basically are a "tree" of attribute/value assertions, with the tree specified
in prefix notation. For example, let's start simple, and build up a complicated
filter. The most basic filter is equality, so let's assume you want to search
for an attribute `email` with a value of `foo@bar.com`. The syntax would be:

```ts
const filter = `(email=foo@bar.com)`;
```

ldapts requires all filters to be surrounded by '()' blocks. OK, that was easy.
Let's now assume that you want to find all records where the email is actually
just anything in the "@bar.com" domain and the location attribute is set to
Seattle:

```ts
const filter = `(&(email=*@bar.com)(l=Seattle))`;
```

Now our filter is actually three LDAP filters. We have an `and` filter (single
amp `&`), an `equality` filter `(the l=Seattle)`, and a `substring` filter.
Substrings are wildcard filters. They use `*` as the wildcard. You can put more
than one wildcard for a given string. For example you could do `(email=*@*bar.com)`
to match any email of @bar.com or its subdomains like "<example@foo.bar.com>".

This also means that any search filter syntax characters, such as the wildcard
character `*` or parentheses, must be escaped (RFC2254 §4 _String Search Filter
Definition_) in order to search for them and to prevent such characters in a
string from an untrusted source to be misinterpreted as syntax characters
(preventing injection attacks).

The easiest way to do that is the `escapeFilter` tagged template literal, which
escapes every interpolated value while leaving the filter syntax itself alone:

```ts
import { escapeFilter } from 'ldapts';
const value = 'x*x@foo.net';
const filter = escapeFilter`(email=${value})`;
```

That'll create a search filter to search for an exact match of `x*x@foo.net`,
not treating `*` as a wildcard character. Interpolated strings and Buffers are
escaped; numbers and booleans are stringified.

Individual values can also be escaped explicitly with the `Filter.escape()`
utility function:

```ts
import { Filter } from 'ldapts';
const value = 'x*x@foo.net';
const filter = `(email=${Filter.escape(value)})`;
```

A value that carries arbitrary octets - an `objectGUID` in Active Directory, for
example - is written with `\xx` escapes and reaches the server as those exact
bytes. Note that the octets of a binary attribute are not the bytes of its
human-readable form: a GUID, for instance, is stored with its first three groups
in little-endian order, so it has to be turned into those 16 octets first.

```ts
import { escapeFilter } from 'ldapts';
const guidAsOctets = Buffer.from('4ecec2f4081f5843abdcfe3f035af4cd', 'hex');
const filter = escapeFilter`(objectGUID=${guidAsOctets})`;
```

Now, let's say we also want to set our filter to include a
specification that either the employeeType _not_ be a manager nor a secretary:

```ts
const filter = `(&(email=*@bar.com)(l=Seattle)(!(|(employeeType=manager)(employeeType=secretary))))`;
```

The `not` character is represented as a `!`, the `or` as a single pipe `|`.
It gets a little bit complicated, but it's actually quite powerful, and lets you
find almost anything you're looking for.

#### Return buffer for specific attribute

Sometimes you may want to get a buffer back instead of a string for an attribute value. Depending on the server software,
you may be able to append `;binary`
(the [binary attribute subtype](https://docs.oracle.com/cd/E19424-01/820-4809/bcacz/index.html)) to the attribute name,
to have the value returned as a Buffer.

```ts
const searchResults = await ldapClient.search('ou=Users,o=5be4c382c583e54de6a3ff52,dc=jumpcloud,dc=com', {
  filter: '(mail=peter.parker@marvel.com)',
  attributes: ['jpegPhoto;binary'],
});
```

However, some servers are very strict when it comes to the binary attribute subtype and will only acknowledge it if
there is an associated AN.1 type or valid BER encoding. In those cases, you can tell ldapts to explicitly return a
Buffer for an attribute:

```ts
const searchResult = await client.search('ou=Users,o=5be4c382c583e54de6a3ff52,dc=jumpcloud,dc=com', {
  filter: '(mail=peter.parker@marvel.com)',
  explicitBufferAttributes: ['jpegPhoto'],
});
```

### unbind

`unbind()`

Used to indicate that the client wants to close the connection to the directory server.

Example:

```ts
await client.unbind();
```

## Usage Examples

### Authenticate example

```ts
const { Client } = require('ldapts');

const url = 'ldap://ldap.forumsys.com:389';
const bindDN = 'cn=read-only-admin,dc=example,dc=com';
const password = 'password';

const client = new Client({
  url,
});

let isAuthenticated;
try {
  await client.bind(bindDN, password);
  isAuthenticated = true;
} catch (ex) {
  isAuthenticated = false;
} finally {
  await client.unbind();
}
```

### Search example

```ts
const { Client } = require('ldapts');

const url = 'ldaps://ldap.jumpcloud.com';
const bindDN = 'uid=tony.stark,ou=Users,o=5be4c382c583e54de6a3ff52,dc=jumpcloud,dc=com';
const password = 'MyRedSuitKeepsMeWarm';
const searchDN = 'ou=Users,o=5be4c382c583e54de6a3ff52,dc=jumpcloud,dc=com';

const client = new Client({
  url,
  tlsOptions: {
    rejectUnauthorized: args.rejectUnauthorized,
  },
});

try {
  await client.bind(bindDN, password);

  const { searchEntries, searchReferences } = await client.search(searchDN, {
    scope: 'sub',
    filter: '(mail=peter.parker@marvel.com)',
  });
} catch (ex) {
  throw ex;
} finally {
  await client.unbind();
}
```

### Delete Active Directory entry example

```ts
const { Client } = require('ldapts');

const url = 'ldap://127.0.0.1:1389';
const bindDN = 'uid=foo,dc=example,dc=com';
const password = 'bar';
const dnToDelete = 'uid=foobar,dc=example,dc=com';

const client = new Client({
  url,
});

try {
  await client.bind(bindDN, password);

  await client.del(dnToDelete);
} catch (ex) {
  if (ex instanceof InvalidCredentialsError) {
    // Handle authentication specifically
  }

  throw ex;
} finally {
  await client.unbind();
}
```

## `using` declaration with TypeScript

For more details look have a look at [using Declarations and Explicit Resource Management](https://www.typescriptlang.org/docs/handbook/release-notes/typescript-5-2.html)

```ts
{
  await using client = new Client({
    url: 'ldap://127.0.0.1:1389',
  });
  await client.bind(bindDN, password);
}
// unbind is called
```

## Configuring Secure Connections

When configuring secure connections in `ldapts`, it is important to choose the appropriate TLS method (via the `Client` constructor or `client.startTLS`) based
on your LDAP server's requirements. Prefer connecting securely from the Client constructor if the server supports LDAP over SSL. If that's not available but the
connection can be upgraded to a secure connection, then connect insecurely and call startTLS to upgrade the connection to be secure.

### Use `Client` Constructor for LDAPS

If the LDAP server requires `ldaps://` (LDAP over SSL), specify `ldaps://` in the `url` and provide `tlsOptions` to the Client constructor to handle certificate validation.
This will establish a secure connection to the LDAP server over TLS from the moment the LDAP client is instantiated.

Example:

```ts
import { Client } from 'ldapts';
import fs from 'fs';
const client = new Client({
  url: 'ldaps://ldap.example.com',
  tlsOptions: {
    ca: [fs.readFileSync('/path/to/ca-cert.pem')],
  },
});
```

### Use `client.startTLS` for STARTTLS

If the server is unable to support LDAP over SSL but supports `STARTTLS`, the connection can be upgraded to a secure connection.
Connect to the server using `ldap://` and call `client.startTLS()` to upgrade to a secure connection.

Example:

```ts
import { Client } from 'ldapts';
import fs from 'fs';
const client = new Client({ url: 'ldap://ldap.example.com' });
async function connectWithStartTLS() {
  await client.startTLS({
    ca: [fs.readFileSync('/path/to/ca-cert.pem')],
  });
}
```

## Common Errors

### Client network socket disconnected before secure TLS connection was established

Cause: There is a mismatch between the LDAP protocol being used by the client and server. For example,
The server expects an `ldaps://` connection, but the client uses `ldap://` without upgrading to TLS.
Alternatively, the client is configured to use LDAP over SSL, but is connecting to the server using the `ldap://` protocol.

Solution: Review the configuration options above and ensure that the client and server are configured to use the same protocol.
If connecting to a `ldap://` address, call `startTLS()` to upgrade the connection. If connecting to an `ldaps://` protocol,
provide the TLS options in the `Client` constructor.

### UNABLE_TO_VERIFY_LEAF_SIGNATURE

Cause: The LDAP server's certificate is untrusted, often due to a self-signed certificate or an incomplete certificate chain.

Solution(s):

- Provide the CA certificate to establish trust:

  ```ts
  import fs from 'fs';

  const client = new Client({
    url: 'ldaps://ldap.example.com',
    tlsOptions: {
      ca: [fs.readFileSync('/path/to/ca-cert.pem')],
    },
  });
  ```

- Allow self-signed certificates (not recommended for production):

  ```ts
  const client = new Client({
    url: 'ldaps://ldap.example.com',
    tlsOptions: {
      rejectUnauthorized: false, // Allow untrusted certificates
    },
  });
  ```

### ECONNREFUSED

Cause: The LDAP server is not reachable at the specified host and port, or the server is not listening on the expected protocol.

Solution:

- Verify the server address, port, and protocol in the `url`.
- Ensure the server is running and accessible.
- Check firewall rules to allow connections on the required port (636 for `ldaps`, 389 for `ldap`).

### Handshake inactivity timeout

Cause: The server takes too long to respond to the TLS handshake due to network latency or misconfiguration.

Solution:

- Check the LDAP server's performance.
- Verify TLS configuration (e.g., ciphers and protocols) on both client and server.
- Increase the timeout if necessary:

  ```ts
  const client = new Client({
    url: 'ldaps://ldap.example.com',
    connectTimeout: 30000, // 30 seconds
  });
  ```

### Self signed certificate in certificate chain

Cause: The server uses a certificate signed by an untrusted CA.

Solution: Provide the CA certificate:

```ts
import fs from 'fs';

const client = new Client({
  url: 'ldaps://ldap.example.com',
  tlsOptions: {
    ca: [fs.readFileSync('/path/to/ca-cert.pem')],
  },
});
```

### DEPTH_ZERO_SELF_SIGNED_CERT

Cause: The LDAP server is using a self-signed certificate without an intermediate CA.

Solution(s):

- Use the server's certificate as the trusted CA:

  ```ts
  import fs from 'fs';

  const client = new Client({
    url: 'ldaps://ldap.example.com',
    tlsOptions: {
      ca: [fs.readFileSync('/path/to/server-cert.pem')],
    },
  });
  ```

- Allow self-signed certificates (not recommended for production):

  ```ts
  const client = new Client({
    url: 'ldaps://ldap.example.com',
    tlsOptions: {
      rejectUnauthorized: false, // Allow self-signed certificates
    },
  });
  ```

## Development

### Generate certificates

Run [generate-certs.js](tests/data/generate-certs.mjs)

```sh
node tests/data/generate-certs.mjs
```

### Start test OpenLDAP server

```shell
docker compose up -d
```

### Close test OpenLDAP server

```shell
docker compose down
```
