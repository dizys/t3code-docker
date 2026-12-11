import assert from 'node:assert/strict';
import test from 'node:test';
import {userPrivilegesDropped} from '../docker/services/privileges.mjs';

const status=lines=>['Name:\tnode','Uid:\t1000\t1000\t1000\t1000',...lines,'Seccomp:\t0',''].join('\n');
const dropped=['CapPrm:\t0000000000000000','CapEff:\t0000000000000000'];

test('user worker accepts a kernel that reports no_new_privs as set',()=>{
  assert.equal(userPrivilegesDropped(status([...dropped,'NoNewPrivs:\t1'])),true);
});

test('user worker accepts a kernel older than 4.10 that has no NoNewPrivs line',()=>{
  assert.equal(userPrivilegesDropped(status(dropped)),true);
});

test('user worker refuses a kernel that reports no_new_privs as unset',()=>{
  assert.equal(userPrivilegesDropped(status([...dropped,'NoNewPrivs:\t0'])),false);
});

test('user worker refuses leftover capabilities with or without a NoNewPrivs line',()=>{
  for(const extra of [[],['NoNewPrivs:\t1']]){
    assert.equal(userPrivilegesDropped(status(['CapPrm:\t0000000000000000','CapEff:\t0000000000000400',...extra])),false);
    assert.equal(userPrivilegesDropped(status(['CapPrm:\t0000000000000400','CapEff:\t0000000000000000',...extra])),false);
  }
});

test('user worker refuses a status without capability lines',()=>{
  assert.equal(userPrivilegesDropped(status(['NoNewPrivs:\t1'])),false);
  assert.equal(userPrivilegesDropped(status([])),false);
});
