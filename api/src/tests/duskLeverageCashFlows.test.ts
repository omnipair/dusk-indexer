import test from 'node:test';
import assert from 'node:assert/strict';
import { foldLeverageCashFlows, LeverageCashFlowEvent } from '../services/duskLeverageCashFlows';

const position = {address:'position',market:'market',openedSlot:100,marginRaw:'100',collateralRaw:'300',debtShares:'200',principalRaw:'200',parkedRaw:'0'};
const payload = {position:'position',market:'market',owner:'owner',debt_asset_mint:'debt',collateral_asset_mint:'collateral',
  margin_amount:'100',borrowed_amount:'200',collateral_amount:'300',debt_shares:'200'};
/** A liquidation that recovered this much principal. */
const repaidLoss = (principal_repaid: string, principal_written_off = '0') => ({principal_repaid,interest_paid:'0',principal_written_off,interest_canceled:'0',surplus:'0'});
const opened: LeverageCashFlowEvent = {eventName:'LeveragePositionOpened',slot:100,payload};
const update = (slot: number, patch: Record<string,unknown> = {}): LeverageCashFlowEvent => ({eventName:'LeveragePositionUpdated',slot,
  payload:{...payload,owner_debit:'0',owner_credit:'0',collateral_delta:'0',debt_delta:'0',interest_paid:'0',parked:'0',...patch}});

test('repayment/additions are capital; withdrawals and size-only changes do not invent profit', () => {
  const rows = [opened,update(101,{owner_debit:'50',debt_delta:'-50',debt_shares:'150'}),
    update(102,{collateral_delta:'50',collateral_amount:'350'}),update(103,{owner_debit:'20',collateral_delta:'50',collateral_amount:'400'}),
    update(104,{owner_credit:'40',collateral_delta:'-100',collateral_amount:'300',debt_shares:'150'})];
  const expected = {address:'position',market:'market',openedSlot:100,sourceSlot:110,status:'available',
    basis:'entry-margin-owner-flows.v1',contributedRaw:'170',withdrawnRaw:'40'};
  const current = {...position,debtShares:'150',principalRaw:'150'};
  assert.deepEqual(foldLeverageCashFlows('owner',current,rows,110),expected);
  assert.deepEqual(foldLeverageCashFlows('owner',current,[...rows].reverse(),110),expected);
});

test('liquidation owner credits count, keeper rewards do not, and debt-free collateral retains its basis', () => {
  const state = {owner:'owner',closed:false,leverage_collateral_amount:'250',leverage_debt_shares:'0'};
  const rows = [opened,{eventName:'FlashLiquidationSettled',slot:101,payload:{market:'market',position:'position',leverage:true,
    owner_surplus:'1',collateral_debit:'20',loss:repaidLoss('50'),position_state:{...state,leverage_collateral_amount:'280',leverage_debt_shares:'150'}}},
    {eventName:'EmergencyLiquidationSettled',slot:102,payload:{market:'market',position:'position',leverage:true,
      quote:{owner_credit:'2',reward_credit:'100',collateral_debit:'30',loss:repaidLoss('120','30')},position_state:state}}];
  const result = foldLeverageCashFlows('owner',{...position,collateralRaw:'250',debtShares:'0',principalRaw:'0'},rows,110);
  assert.equal(result.status,'available');
  assert.equal('withdrawnRaw' in result && result.withdrawnRaw,'3');
});

/** The program's opening basis: released in proportion to every collateral debit, raised by an increase's credited margin. */
const held = (margin: bigint, before: bigint, after: bigint) => (((margin<<64n)*after/before)>>64n).toString();

test('a resized position keeps its whole contributed capital, not the margin left on the account', () => {
  const settled = (eventName: string, patch: Record<string,unknown>): LeverageCashFlowEvent => ({eventName,slot:101,
    payload:{market:'market',position:'position',leverage:true,...patch,
      position_state:{owner:'owner',closed:false,leverage_collateral_amount:'160',leverage_debt_shares:'110'}}});
  const smaller = {...position,marginRaw:held(100n,300n,160n),collateralRaw:'160',debtShares:'110',principalRaw:'110'};
  assert.equal(smaller.marginRaw,'53');
  for (const [name,row,withdrawn] of [
    ['partial flash liquidation',settled('FlashLiquidationSettled',{owner_surplus:'0',collateral_debit:'140',loss:repaidLoss('90')}),'0'],
    ['partial emergency liquidation',settled('EmergencyLiquidationSettled',{quote:{owner_credit:'4',reward_credit:'9',collateral_debit:'140',loss:repaidLoss('90')}}),'4'],
    ['decrease or partial close',update(101,{owner_credit:'70',collateral_delta:'-140',debt_delta:'-90',collateral_amount:'160',debt_shares:'110'}),'70'],
  ] as const) {
    const flow = foldLeverageCashFlows('owner',smaller,[opened,row],110);
    assert.deepEqual(flow.status === 'available' && [flow.contributedRaw,flow.withdrawnRaw],['100',withdrawn],name);
  }
  // An increase after the decrease credits 20 of the 21 it was paid (a transfer fee) to the margin.
  const rows = [opened,update(101,{owner_credit:'70',collateral_delta:'-140',debt_delta:'-90',collateral_amount:'160',debt_shares:'110'}),
    update(102,{owner_debit:'21',collateral_delta:'80',debt_delta:'60',collateral_amount:'240',debt_shares:'170'})];
  const larger = {...position,marginRaw:'73',collateralRaw:'240',debtShares:'170',principalRaw:'170'};
  const flow = foldLeverageCashFlows('owner',larger,rows,110);
  assert.deepEqual(flow.status === 'available' && [flow.contributedRaw,flow.withdrawnRaw],['121','70']);
});

test('an account holding more margin than the history paid in is missing history', () => {
  assert.equal(foldLeverageCashFlows('owner',{...position,marginRaw:'100'},[opened],110).status,'available');
  assert.equal(foldLeverageCashFlows('owner',{...position,marginRaw:'101'},[opened],110).status,'unavailable');
});

test('a missing event is unknown even when a later one matches the account', () => {
  const read = (current: typeof position,rows: LeverageCashFlowEvent[]) => {
    const flow = foldLeverageCashFlows('owner',current,rows,110);
    return flow.status === 'available' ? [flow.contributedRaw,flow.withdrawnRaw] : flow.status;
  };
  // A size-only change leaves the debt alone, so only the collateral tells.
  const sold = update(101,{owner_credit:'90',collateral_delta:'-140',collateral_amount:'160'});
  const added = update(102,{owner_debit:'10',debt_delta:'-10',collateral_amount:'160',debt_shares:'190'});
  const smaller = {...position,marginRaw:'53',collateralRaw:'160',debtShares:'190',principalRaw:'190'};
  assert.deepEqual(read(smaller,[opened,sold,added]),['110','90']);
  assert.equal(read(smaller,[opened,added]),'unavailable');
  // A repayment changes no collateral or margin, so only the principal tells.
  const repaid = update(101,{owner_debit:'50',debt_delta:'-50',debt_shares:'150'});
  for (const [name,next,current,contributed,withdrawn] of [
    ['increase',update(102,{owner_debit:'20',collateral_delta:'50',debt_delta:'30',collateral_amount:'350',debt_shares:'180'}),
      {...position,marginRaw:'120',collateralRaw:'350',debtShares:'180',principalRaw:'180'},'170','0'],
    ['partial close',update(102,{owner_credit:'5',collateral_delta:'-150',debt_delta:'-75',collateral_amount:'150',debt_shares:'75'}),
      {...position,marginRaw:'50',collateralRaw:'150',debtShares:'75',principalRaw:'75'},'150','5'],
    ['partial liquidation',{eventName:'FlashLiquidationSettled',slot:102,payload:{market:'market',position:'position',leverage:true,owner_surplus:'0',
      collateral_debit:'100',loss:repaidLoss('50'),position_state:{owner:'owner',closed:false,leverage_collateral_amount:'200',leverage_debt_shares:'100'}}},
      {...position,marginRaw:'66',collateralRaw:'200',debtShares:'100',principalRaw:'100'},'150','0'],
    ['second repayment',update(102,{owner_debit:'10',debt_delta:'-10',debt_shares:'140'}),{...position,debtShares:'140',principalRaw:'140'},'160','0'],
    // Repaying the rest resets the debt, never the count of what was paid.
    ['full repayment',update(102,{owner_debit:'150',debt_delta:'-150',debt_shares:'0'}),{...position,debtShares:'0',principalRaw:'0'},'300','0'],
  ] as const) {
    assert.deepEqual(read(current,[opened,repaid,next]),[contributed,withdrawn],name);
    assert.equal(read(current,[opened,next]),'unavailable',name);
  }
});

test('interest is not principal, and each repayment or liquidation may round by one atom', () => {
  const read = (principalRaw: string,rows: LeverageCashFlowEvent[]) =>
    foldLeverageCashFlows('owner',{...position,debtShares:'150',principalRaw},[opened,...rows],110).status;
  const repaid = update(101,{owner_debit:'60',debt_delta:'-60',interest_paid:'10',debt_shares:'150'});
  for (const principal of ['149','150','151']) assert.equal(read(principal,[repaid]),'available',principal);
  for (const principal of ['148','152']) assert.equal(read(principal,[repaid]),'unavailable',principal);
  // So may a liquidation.
  const settled: LeverageCashFlowEvent = {eventName:'FlashLiquidationSettled',slot:101,payload:{market:'market',position:'position',leverage:true,
    owner_surplus:'0',collateral_debit:'0',loss:repaidLoss('30','20'),
    position_state:{owner:'owner',closed:false,leverage_collateral_amount:'300',leverage_debt_shares:'150'}}};
  for (const principal of ['149','150','151']) assert.equal(read(principal,[settled]),'available',principal);
  for (const principal of ['148','152']) assert.equal(read(principal,[settled]),'unavailable',principal);
  // Nothing rounds without either.
  const idle = update(101,{debt_shares:'150'});
  assert.equal(read('200',[idle]),'available');
  for (const principal of ['199','201']) assert.equal(read(principal,[idle]),'unavailable',principal);
});

test('collateral withdrawn from a repaid position leaves its history unknown', () => {
  // Paid in the collateral token, so it has no place among debt-token flows.
  const withdrawn: LeverageCashFlowEvent = {eventName:'RepaidLeveragePartlyWithdrawn',slot:102,payload:{market:'market',position:'position',
    owner:'owner',base_received:'250',quote_received:'0',collateral_remaining:'50'}};
  const repaid = update(101,{owner_debit:'200',debt_delta:'-200',debt_shares:'0'}),borrowed = update(103,{collateral_delta:'60',debt_delta:'60',collateral_amount:'110',debt_shares:'60'});
  const current = {...position,marginRaw:'16',collateralRaw:'110',debtShares:'60',principalRaw:'60'};
  for (const rows of [[opened,repaid,withdrawn,borrowed],[opened,repaid,borrowed]])
    assert.equal(foldLeverageCashFlows('owner',current,rows,110).status,'unavailable');
});

test('a parked payout is a withdrawal once paid, and only while the account agrees', () => {
  const paid = (slot: number, received: string, closed = false): LeverageCashFlowEvent => ({eventName:'ParkedPayoutWithdrawn',slot,
    payload:{market:'market',position:'position',owner:'owner',debt_asset_mint:'debt',received,remaining:'0',closed}});
  const rows = [opened,update(101,{owner_credit:'40',parked:'30',collateral_delta:'-140',debt_delta:'-90',collateral_amount:'160',debt_shares:'110'})];
  const current = {...position,marginRaw:'53',collateralRaw:'160',debtShares:'110',principalRaw:'110'};
  const read = (parkedRaw: string,events: LeverageCashFlowEvent[]) => {
    const flow = foldLeverageCashFlows('owner',{...current,parkedRaw},events,110);
    return flow.status === 'available' ? flow.withdrawnRaw : flow.status;
  };
  assert.equal(read('30',rows),'40');
  assert.equal(read('10',[...rows,paid(102,'20')]),'60');
  assert.equal(read('0',[...rows,paid(102,'20'),paid(103,'10')]),'70');
  // The account and the events are read at different slots: neither side's payment is lost or counted twice.
  assert.equal(read('0',rows),'unavailable');
  assert.equal(read('30',[...rows,paid(102,'30')]),'unavailable');
  // An earlier life ended in the slot this one opened: nothing else in that slot can be told apart.
  assert.equal(foldLeverageCashFlows('owner',position,[paid(100,'30',true),opened],110).status,'available');
  for (const earlier of [update(100),paid(100,'5')])
    assert.equal(foldLeverageCashFlows('owner',position,[earlier,paid(100,'30',true),opened],110).status,'unavailable');
  // Its last repayment is not this life's capital, even when the event that closed it is missing.
  assert.equal(foldLeverageCashFlows('owner',position,[update(100,{owner_debit:'80',debt_delta:'-80',debt_shares:'0'}),opened],110).status,'unavailable');
});

test('missing/mismatched history never falls back to original margin as current cost basis', () => {
  for (const rows of [[],[update(101)],[opened,opened],[{...opened,payload:{...payload,margin_amount:'99'}}],
    [opened,update(101,{owner_debit:undefined})],[opened,update(101,{owner:'other'})],
    [opened,update(101,{collateral_amount:'299'})],[opened,update(101,{debt_shares:'199'})],[opened,update(111)],
    [opened,update(101,{interest_paid:undefined})],[{...opened,payload:{...payload,borrowed_amount:undefined}}],
    [opened,{eventName:'LeveragePositionClosed',slot:101,payload}]])
    assert.equal(foldLeverageCashFlows('owner',position,rows,110).status,'unavailable');
  assert.equal(foldLeverageCashFlows('owner',position,[opened],99).status,'unavailable');
});

test('a later reopened PDA excludes old-session payments', () => {
  const rows = [opened,update(101,{owner_debit:'500'}),{...opened,slot:200}];
  const result = foldLeverageCashFlows('owner',{...position,openedSlot:200},rows,210);
  assert.equal(result.status,'available');
  assert.equal('contributedRaw' in result && result.contributedRaw,'100');
});
